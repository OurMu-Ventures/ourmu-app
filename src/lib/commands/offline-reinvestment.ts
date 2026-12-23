import { revalidatePath } from "next/cache";
import type { z } from "zod";

import type { AdminCtx } from "@/lib/commands/context";
import type { OfflineRevocationInput } from "@/lib/commands/offline-reinvestment.input";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { publicError } from "@/lib/db";
import type {
  offlineCompletionSchema,
  offlineReinvestmentSchema,
} from "@/lib/offline-reinvestment";

export {
  offlineCompletionSchema as offlineCompletionInput,
  offlineReinvestmentSchema as offlineReinvestmentInput,
} from "@/lib/offline-reinvestment";
export { offlineRevocationInput } from "@/lib/commands/offline-reinvestment.input";

// Commands behind src/actions/offline-reinvestment.ts. Each needs the
// administrator's two-factor state, as the actions always did, and writes its
// audit row inside the database function under the request id passed here.

type OfflineReinvestmentInput = z.infer<typeof offlineReinvestmentSchema>;
type OfflineCompletionInput = z.infer<typeof offlineCompletionSchema>;

const TWO_FACTOR_REQUIRED =
  "Complete administrator two-factor authentication first.";

function refresh() {
  revalidatePath("/admin/maturities/offline");
  revalidatePath("/admin/maturities");
  revalidatePath("/admin/investments");
  revalidatePath("/admin/cycles");
}

/** Records retained offline evidence that an unclaimed partner asked to reinvest. */
export async function recordOfflineReinvestment(
  ctx: AdminCtx,
  input: OfflineReinvestmentInput,
): Promise<CommandResult<{ authorizationId: string | null }>> {
  const adminAal2 = await ctx.mfa();
  if (!adminAal2) return fail("two_factor_required", TWO_FACTOR_REQUIRED);
  const { data, error } = await ctx.db.rpc("record_offline_reinvestment", {
    p_admin_id: ctx.userId,
    p_admin_aal2: adminAal2,
    p_request_id: ctx.newRequestId(),
    p_investment_id: input.investmentId,
    p_cycle_id: input.cycleId,
    p_agreement_hash: input.agreementHash,
    p_amount: Number(input.amount),
    p_authorized_on: input.authorizedOn,
    p_method: input.method,
    p_evidence_reference: input.evidenceReference,
    p_verification_notes: input.verificationNotes,
    p_target_maturity_date: input.targetMaturityDate,
    p_target_return_bps: input.targetReturnBps,
    p_identity_verified: true,
    p_settlement_checked: true,
    p_agreement_accepted: true,
  });
  if (error)
    return fail(
      "offline_authorization_not_recorded",
      publicError(
        error,
        "Authorization could not be recorded. Refresh and review the terms.",
      ),
    );
  refresh();
  return ok(
    "Offline authorization recorded. Review it below before completing the reinvestment.",
    { authorizationId: typeof data === "string" ? data : null },
  );
}

/** Turns a recorded authorization into the active investment and its receipt. */
export async function completeOfflineReinvestment(
  ctx: AdminCtx,
  input: OfflineCompletionInput,
): Promise<CommandResult<{ investmentId: string | null }>> {
  const adminAal2 = await ctx.mfa();
  if (!adminAal2) return fail("two_factor_required", TWO_FACTOR_REQUIRED);
  const { data, error } = await ctx.db.rpc("complete_offline_reinvestment", {
    p_admin_id: ctx.userId,
    p_admin_aal2: adminAal2,
    p_request_id: ctx.newRequestId(),
    p_authorization_id: input.authorizationId,
    p_confirmation: input.confirmation,
  });
  if (error)
    return fail(
      "offline_reinvestment_not_completed",
      publicError(error, "Completion failed. No investment was created."),
    );
  refresh();
  return ok(
    "Reinvestment completed. The active investment and receipt were recorded together.",
    { investmentId: typeof data === "string" ? data : null },
  );
}

/** Revokes an authorization that has not been completed. */
export async function revokeOfflineReinvestment(
  ctx: AdminCtx,
  input: OfflineRevocationInput,
): Promise<CommandResult<{ authorizationId: string }>> {
  const adminAal2 = await ctx.mfa();
  if (!adminAal2) return fail("two_factor_required", TWO_FACTOR_REQUIRED);
  const { error } = await ctx.db.rpc("revoke_offline_reinvestment", {
    p_admin_id: ctx.userId,
    p_admin_aal2: adminAal2,
    p_request_id: ctx.newRequestId(),
    p_authorization_id: input.authorizationId,
    p_reason: input.reason,
  });
  if (error)
    return fail(
      "offline_authorization_not_revoked",
      publicError(
        error,
        "Revocation failed. Completed reinvestments cannot be revoked here.",
      ),
    );
  refresh();
  return ok(
    "Authorization revoked. Its original evidence remains in the audit history.",
    { authorizationId: input.authorizationId },
  );
}
