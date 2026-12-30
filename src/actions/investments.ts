"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";

import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import { ugxWhole } from "@/lib/format";
import { requireAdmin, requireInvestor } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import {
  activateInvestment as activateInvestmentCommand,
  cancelInvestment as cancelInvestmentCommand,
  expireInvestment as expireInvestmentCommand,
  renameInvestment as renameInvestmentCommand,
  renameInvestmentInput,
  requestInvestment as requestInvestmentCommand,
} from "@/lib/commands/investments";
import { toActionState } from "@/lib/commands/result";
import { requestId, toBytea } from "@/lib/db";
import { agreementPdfUrl } from "@/lib/queries/documents";
import { fingerprintRequestValue } from "@/lib/security/crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  activationSchema,
  investmentRequestSchemaForLimit,
  MIN_INVESTMENT_UGX,
  type ActionState,
} from "@/lib/validation";

export async function renameInvestment(input: {
  investmentId: string;
  alias: string;
}) {
  const profile = await requireInvestor();
  const parsed = renameInvestmentInput.safeParse(input);
  if (!parsed.success)
    return {
      ok: false as const,
      message: "Use a name of at most 80 characters.",
    };
  // The ownership check reads through the session client, as before.
  const result = await renameInvestmentCommand(
    webContext.investor(profile, { createAdminClient }),
    parsed.data,
    { reader: createClient },
  );
  return result.ok
    ? { ok: true as const, alias: result.data.alias }
    : { ok: false as const, message: result.message };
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
  return toActionState(
    await requestInvestmentCommand(
      webContext.investor(profile, {
        createAdminClient,
        requestId,
        headers,
        toBytea,
        fingerprintRequestValue,
      }),
      {
        accountId: accountId.data,
        cycleId: parsed.data.cycleId,
        agreementVersionId: parsed.data.agreementVersionId as string,
        principalUgx: parsed.data.principalUgx,
        agreementAccepted: parsed.data.agreementAccepted,
      },
    ),
  );
}

export async function cancelInvestment(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const investmentId = String(formData.get("investmentId") ?? "");
  return toActionState(
    await cancelInvestmentCommand(
      webContext.investor(profile, { createAdminClient, requestId }),
      { investmentId },
    ),
  );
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
    // Shown only for a payment dated before the reservation.
    paidBeforeReason: formData.get("paidBeforeReason") ?? undefined,
    confirmation: formData.get("confirmation"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message:
        "Check the bank receipt details, including the payment received date (Uganda calendar date) and any reason asked for (10 to 500 characters), and type ACTIVATE exactly.",
    };
  const result = await activateInvestmentCommand(
    webContext.admin(profile, { createAdminClient, createClient, requestId }),
    parsed.data,
  );
  if (!result.ok) return toActionState(result);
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
  return toActionState(
    await expireInvestmentCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      { investmentId },
    ),
  );
}

export async function getAgreementDownloadUrl(agreementId: string) {
  const profile = await requireInvestor();
  // An administrator may open any partner's agreement; a partner only their own.
  return agreementPdfUrl(createAdminClient(), {
    agreementId,
    ownerId: profile.role !== "admin" ? profile.id : null,
    seconds: 60,
  });
}
