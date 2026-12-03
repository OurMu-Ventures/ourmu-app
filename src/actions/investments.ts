"use server";

import { headers } from "next/headers";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";

import {
  activationErrorMessage,
  activationErrorCode,
} from "@/lib/activation-errors";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import { reservationErrorMessage } from "@/lib/reservation-errors";
import { ugxWhole } from "@/lib/format";
import { requireAdmin, requireInvestor } from "@/lib/auth";
import { publicError, requestId, toBytea } from "@/lib/db";
import { fingerprintRequestValue } from "@/lib/security/crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  activationSchema,
  investmentRequestSchemaForLimit,
  MIN_INVESTMENT_UGX,
  type ActionState,
} from "@/lib/validation";

const renameSchema = z.object({
  investmentId: z.uuid(),
  alias: z.string().trim().max(80),
});

export async function renameInvestment(input: {
  investmentId: string;
  alias: string;
}) {
  const profile = await requireInvestor();
  const parsed = renameSchema.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      message: "Use a name of at most 80 characters.",
    };

  const client = await createClient();
  const { data: visible, error: readError } = await client
    .from("investments")
    .select("id")
    .eq("id", parsed.data.investmentId)
    .eq("investor_id", profile.id)
    .maybeSingle();
  if (readError || !visible)
    return {
      ok: false as const,
      message: "Investment unavailable. Refresh and try again.",
    };

  const alias = parsed.data.alias || null;
  const admin = createAdminClient();
  const { data: updated, error } = await admin
    .from("investments")
    .update({ alias })
    .eq("id", parsed.data.investmentId)
    .eq("investor_id", profile.id)
    .select("id")
    .maybeSingle();
  if (error || !updated)
    return {
      ok: false as const,
      message: "Could not save the name. Try again.",
    };

  revalidatePath("/dashboard");
  revalidatePath("/investments");
  revalidatePath(`/investments/${parsed.data.investmentId}`);
  return { ok: true as const, alias };
}

export async function renameInvestmentForm(formData: FormData): Promise<void> {
  await renameInvestment({
    investmentId: String(formData.get("investmentId") ?? ""),
    alias: String(formData.get("alias") ?? ""),
  });
}

export async function requestInvestment(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const accountId = z.uuid().safeParse(formData.get("accountId"));
  if (!accountId.success) return { ok: false, message: "Choose an investment account and try again." };
  const limitUgx = effectiveInvestmentLimit(profile.investment_limit_ugx);
  if (!formData.get("agreementVersionId"))
    return {
      ok: false,
      message:
        "Reload the investment page to review and accept the current agreement.",
    };
  const parsed = investmentRequestSchemaForLimit(limitUgx).safeParse({
    cycleId: formData.get("cycleId"),
    agreementVersionId: formData.get("agreementVersionId") ?? "",
    principalUgx: formData.get("principalUgx"),
    agreementAccepted: formData.get("agreementAccepted"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message: `Enter a whole-shilling amount from ${ugxWhole(MIN_INVESTMENT_UGX)} to ${ugxWhole(limitUgx)} and accept the current agreement.`,
    };
  const requestHeaders = await headers();
  const ip = requestHeaders.get("x-forwarded-for")?.split(",")[0] ?? "unknown";
  const admin = createAdminClient();
  const requestUuid = requestId();
  const { error } = await admin.rpc("request_account_investment", {
    p_account_id: accountId.data,
    p_investor_id: profile.id,
    p_cycle_id: parsed.data.cycleId,
    p_principal_ugx: Number(parsed.data.principalUgx),
    p_request_id: requestUuid,
    p_user_agent: requestHeaders.get("user-agent") ?? "unknown",
    p_ip_fingerprint: toBytea(fingerprintRequestValue("ip", ip)),
    p_expected_agreement_version_id: parsed.data.agreementVersionId as string,
  });
  if (error) {
    const reason = reservationErrorMessage(error);
    console.error("investment.reservation_failed", {
      requestId: requestUuid,
      code: activationErrorCode(error),
      recognized: reason !== null,
    });
    return {
      ok: false,
      message: reason
        ? `${reason} No reservation was created.`
        : `The reservation could not be created. Contact support with reference ${requestUuid}.`,
    };
  }
  revalidatePath("/dashboard");
  revalidatePath("/investments");
  return {
    ok: true,
    message: `Investment reserved.${process.env.DEPOSIT_SLIPS_ENABLED === "true" ? " You can return to this reservation to upload a deposit slip (optional)." : ""} Transfer the exact amount shown. Your reservation stays pending until an administrator activates or expires it, or you cancel it.`,
  };
}

export async function cancelInvestment(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const investmentId = String(formData.get("investmentId") ?? "");
  const admin = createAdminClient();
  const { error } = await admin.rpc("cancel_investment", {
    p_investor_id: profile.id,
    p_investment_id: investmentId,
    p_request_id: requestId(),
  });
  if (error) {
    const message = publicError(error, "Cancellation failed.");
    // The administrator may have resolved the reservation since it was displayed.
    if (message.toLowerCase().includes("cannot be cancelled"))
      return {
        ok: false,
        message:
          "This reservation is no longer pending and cannot be cancelled. Refresh to see its updated status.",
      };
    return { ok: false, message };
  }
  revalidatePath("/dashboard");
  revalidatePath("/investments");
  return { ok: true, message: "Reservation cancelled." };
}

export async function activateInvestment(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = activationSchema.safeParse({
    investmentId: formData.get("investmentId"),
    bankReference: formData.get("bankReference"),
    receivedAmountUgx: formData.get("receivedAmountUgx"),
    receivedDate: formData.get("receivedDate"),
    confirmation: formData.get("confirmation"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message:
        "Check the bank receipt details, including the payment received date (Uganda calendar date), and type ACTIVATE exactly.",
    };
  const supabase = await createClient();
  const { data: aal } =
    await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  const admin = createAdminClient();
  const activationRequestId = requestId();
  const { error } = await admin.rpc("activate_investment", {
    p_admin_id: profile.id,
    p_investment_id: parsed.data.investmentId,
    p_bank_reference: parsed.data.bankReference,
    p_received_amount_ugx: Number(parsed.data.receivedAmountUgx),
    p_received_date: parsed.data.receivedDate,
    p_confirmation: parsed.data.confirmation,
    p_admin_aal2: aal?.currentLevel === "aal2",
    p_request_id: activationRequestId,
  });
  if (error) {
    const reason = activationErrorMessage(error);
    console.error("investment.activation_failed", {
      requestId: activationRequestId,
      investmentId: parsed.data.investmentId,
      code: activationErrorCode(error),
      recognized: reason !== null,
    });
    return {
      ok: false,
      message: reason
        ? `${reason} No records were changed.`
        : `Activation could not be completed. No records were changed. Contact support with reference ${activationRequestId}.`,
    };
  }
  revalidatePath("/admin/activations");
  revalidatePath("/admin/investments");
  revalidatePath("/admin");
  redirect(
    `/admin/activations?activated=${parsed.data.investmentId}#activation-success`,
  );
}

export async function expireInvestment(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const investmentId = String(formData.get("investmentId") ?? "");
  if (formData.get("confirmation") !== "EXPIRE")
    return {
      ok: false,
      message: "Type EXPIRE exactly to expire this reservation.",
    };
  const supabase = await createClient();
  const { data: aal } =
    await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  const admin = createAdminClient();
  const { error } = await admin.rpc("expire_investment", {
    p_admin_id: profile.id,
    p_investment_id: investmentId,
    p_confirmation: "EXPIRE",
    p_admin_aal2: aal?.currentLevel === "aal2",
    p_request_id: requestId(),
  });
  if (error)
    return {
      ok: false,
      message: publicError(error, "The reservation could not be expired."),
    };
  for (const path of [
    "/admin/activations",
    "/admin/investments",
    "/admin",
    "/investments",
    `/investments/${investmentId}`,
    "/dashboard",
  ])
    revalidatePath(path);
  return { ok: true, message: "Reservation expired." };
}

export async function getAgreementDownloadUrl(agreementId: string) {
  const profile = await requireInvestor();
  const admin = createAdminClient();
  let query = admin
    .from("investment_agreements")
    .select("pdf_path,pdf_status,investor_id")
    .eq("id", agreementId);
  if (profile.role !== "admin") query = query.eq("investor_id", profile.id);
  const { data } = await query.single();
  if (!data?.pdf_path || data.pdf_status !== "ready") return null;
  const { data: signed } = await admin.storage
    .from("agreements")
    .createSignedUrl(data.pdf_path, 60);
  return signed?.signedUrl ?? null;
}
