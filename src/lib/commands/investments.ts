import { revalidatePath } from "next/cache";

import type { z } from "zod";

import {
  activationErrorCode,
  activationErrorMessage,
} from "@/lib/activation-errors";
import type {
  AdminCtx,
  CommandDb,
  InvestorCtx,
} from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { publicError } from "@/lib/db";
import { ugxWhole } from "@/lib/format";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import { reservationErrorMessage } from "@/lib/reservation-errors";
import {
  investmentRequestSchemaForLimit,
  MIN_INVESTMENT_UGX,
  type activationSchema,
} from "@/lib/validation";

import type {
  RenameInvestmentInput,
  ReserveInvestmentInput,
} from "@/lib/commands/investments.input";

export {
  agreementDocumentInput,
  cancelInvestmentInput,
  expireInvestmentInput,
  renameInvestmentInput,
  reserveInvestmentInput,
} from "@/lib/commands/investments.input";
export { activationSchema as activateInvestmentInput } from "@/lib/validation";

// Commands behind src/actions/investments.ts.

/**
 * A client to check ownership through before a service-role write. The web
 * passes the cookie session client, so row-level security is a second line
 * behind the explicit owner filter, as it was in the action. Without one the
 * service-role client is used and the owner filter alone decides.
 */
type OwnershipReader = () => Promise<Pick<CommandDb, "from">>;

/** Sets or clears the caller's own name for one of their investments. */
export async function renameInvestment(
  ctx: InvestorCtx,
  input: RenameInvestmentInput,
  options: { reader?: OwnershipReader } = {},
): Promise<CommandResult<{ alias: string | null }>> {
  const client = options.reader ? await options.reader() : ctx.db;
  const { data: visible, error: readError } = await client
    .from("investments")
    .select("id")
    .eq("id", input.investmentId)
    .eq("investor_id", ctx.userId)
    .maybeSingle();
  if (readError || !visible)
    return fail(
      "investment_unavailable",
      "Investment unavailable. Refresh and try again.",
    );

  const alias = input.alias || null;
  const { data: updated, error } = await ctx.db
    .from("investments")
    .update({ alias })
    .eq("id", input.investmentId)
    .eq("investor_id", ctx.userId)
    .select("id")
    .maybeSingle();
  if (error || !updated)
    return fail("name_not_saved", "Could not save the name. Try again.", {
      retryable: true,
    });

  revalidatePath("/dashboard");
  revalidatePath("/investments");
  revalidatePath(`/investments/${input.investmentId}`);
  return ok(alias ? "Name saved." : "Name cleared.", { alias });
}

/**
 * A stable code for a database rule the error tables recognised: the rule's
 * own wording in snake case. Only call it for a recognised error, so nothing
 * private reaches the caller.
 */
function ruleCode(error: unknown, fallback: string) {
  const { message, code } = (error ?? {}) as {
    message?: unknown;
    code?: unknown;
  };
  if (code === "40001" || code === "40P01") return "update_conflict";
  if (typeof message !== "string") return fallback;
  const slug = message
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 60)
    .replace(/_+$/, "");
  return slug || fallback;
}

function isUpdateConflict(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "40001" || code === "40P01";
}

/**
 * Reserves an investment in the open cycle and records the caller's
 * acceptance of that cycle's agreement, with the caller's user agent and IP
 * fingerprint as evidence. Not idempotent: every successful call is a new
 * reservation and a new acceptance.
 */
export async function requestInvestment(
  ctx: InvestorCtx,
  input: ReserveInvestmentInput,
): Promise<CommandResult<{ investmentId: string | null; requestId: string }>> {
  const limitUgx = effectiveInvestmentLimit(ctx.profile.investment_limit_ugx);
  const parsed = investmentRequestSchemaForLimit(limitUgx).safeParse({
    cycleId: input.cycleId,
    agreementVersionId: input.agreementVersionId,
    principalUgx: input.principalUgx,
    agreementAccepted: input.agreementAccepted,
  });
  if (!parsed.success || !parsed.data.agreementVersionId)
    return fail(
      "invalid_reservation",
      `Enter a whole-shilling amount from ${ugxWhole(MIN_INVESTMENT_UGX)} to ${ugxWhole(limitUgx)} and accept the current agreement.`,
    );
  const evidence = await ctx.evidence();
  const admin = ctx.db;
  const requestUuid = ctx.newRequestId();
  const { data, error } = await admin.rpc("request_account_investment", {
    p_account_id: input.accountId,
    p_investor_id: ctx.userId,
    p_cycle_id: parsed.data.cycleId,
    p_principal_ugx: Number(parsed.data.principalUgx),
    p_request_id: requestUuid,
    p_user_agent: evidence.userAgent,
    p_ip_fingerprint: evidence.ipFingerprint,
    p_expected_agreement_version_id: parsed.data.agreementVersionId,
  });
  if (error) {
    const reason = reservationErrorMessage(error);
    console.error("investment.reservation_failed", {
      requestId: requestUuid,
      code: activationErrorCode(error),
      recognized: reason !== null,
    });
    return reason
      ? fail(
          ruleCode(error, "reservation_refused"),
          `${reason} No reservation was created.`,
          { retryable: isUpdateConflict(error) },
        )
      : fail(
          "reservation_not_created",
          `The reservation could not be created. Contact support with reference ${requestUuid}.`,
          { reference: requestUuid },
        );
  }
  revalidatePath("/dashboard");
  revalidatePath("/investments");
  return ok(
    `Investment reserved.${process.env.DEPOSIT_SLIPS_ENABLED === "true" ? " You can return to this reservation to upload a deposit slip (optional)." : ""} Transfer the exact amount shown. Your reservation stays pending until an administrator activates or expires it, or you cancel it.`,
    {
      investmentId: typeof data === "string" ? data : null,
      requestId: requestUuid,
    },
  );
}

/** Cancels one of the caller's own pending reservations. */
export async function cancelInvestment(
  ctx: InvestorCtx,
  input: { investmentId: string },
): Promise<CommandResult<{ investmentId: string }>> {
  const admin = ctx.db;
  const { error } = await admin.rpc("cancel_investment", {
    p_investor_id: ctx.userId,
    p_investment_id: input.investmentId,
    p_request_id: ctx.newRequestId(),
  });
  if (error) {
    const message = publicError(error, "Cancellation failed.");
    // The administrator may have resolved the reservation since it was displayed.
    if (message.toLowerCase().includes("cannot be cancelled"))
      return fail(
        "reservation_not_pending",
        "This reservation is no longer pending and cannot be cancelled. Refresh to see its updated status.",
      );
    return fail("cancellation_failed", message);
  }
  revalidatePath("/dashboard");
  revalidatePath("/investments");
  return ok("Reservation cancelled.", { investmentId: input.investmentId });
}

/**
 * Activates a pending reservation against a verified bank payment. The
 * database function checks the administrator, the two-factor flag and the
 * typed phrase again.
 */
export async function activateInvestment(
  ctx: AdminCtx,
  input: z.infer<typeof activationSchema>,
): Promise<CommandResult<{ investmentId: string }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const activationRequestId = ctx.newRequestId();
  const { error } = await admin.rpc("activate_investment", {
    p_admin_id: ctx.userId,
    p_investment_id: input.investmentId,
    p_bank_reference: input.bankReference,
    p_received_amount_ugx: Number(input.receivedAmountUgx),
    p_received_date: input.receivedDate,
    p_confirmation: input.confirmation,
    p_admin_aal2: aal2,
    p_request_id: activationRequestId,
    ...(input.paidBeforeReason
      ? { p_paid_before_reason: input.paidBeforeReason }
      : {}),
  });
  if (error) {
    const reason = activationErrorMessage(error);
    console.error("investment.activation_failed", {
      requestId: activationRequestId,
      investmentId: input.investmentId,
      code: activationErrorCode(error),
      recognized: reason !== null,
    });
    return reason
      ? fail(
          ruleCode(error, "activation_refused"),
          `${reason} No records were changed.`,
          { retryable: isUpdateConflict(error) },
        )
      : fail(
          "activation_not_completed",
          `Activation could not be completed. No records were changed. Contact support with reference ${activationRequestId}.`,
          { reference: activationRequestId },
        );
  }
  revalidatePath("/admin/activations");
  revalidatePath("/admin/investments");
  revalidatePath("/admin");
  return ok("Investment activated.", { investmentId: input.investmentId });
}

/** Expires a pending portal reservation that will not be paid. */
export async function expireInvestment(
  ctx: AdminCtx,
  input: { investmentId: string },
): Promise<CommandResult<{ investmentId: string }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { error } = await admin.rpc("expire_investment", {
    p_admin_id: ctx.userId,
    p_investment_id: input.investmentId,
    p_confirmation: "EXPIRE",
    p_admin_aal2: aal2,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "reservation_not_expired",
      publicError(error, "The reservation could not be expired."),
    );
  for (const path of [
    "/admin/activations",
    "/admin/investments",
    "/admin",
    "/investments",
    `/investments/${input.investmentId}`,
    "/dashboard",
  ])
    revalidatePath(path);
  return ok("Reservation expired.", { investmentId: input.investmentId });
}
