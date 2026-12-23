import { revalidatePath } from "next/cache";

import { activationErrorCode } from "@/lib/activation-errors";
import {
  depositErrorMessage,
  type DepositAllocationInput,
} from "@/lib/bank-deposits";
import type { AdminCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";

export { depositAllocationSchema as depositAllocationInput } from "@/lib/bank-deposits";

// Commands behind src/actions/bank-deposits.ts.

/**
 * Posts one verified bank deposit across a partner's reservations and offline
 * placements. `input.requestId` is the caller's own id (the rendered form's,
 * or the one the review step gave an agent): a repeat with the same id
 * replays the original allocation instead of posting the deposit twice.
 *
 * The database function writes its audit rows under that id, not under one
 * from `ctx.newRequestId()`. The agent tool therefore records it against its
 * call (`call.linkRequestId`), which is how those rows are attributed to the
 * agent.
 */
export async function allocateBankDeposit(
  ctx: AdminCtx,
  input: DepositAllocationInput,
): Promise<CommandResult<{ depositId: string; replayed: boolean }>> {
  const adminAal2 = await ctx.mfa();
  const { data, error } = await ctx.db.rpc("allocate_bank_deposit", {
    p_admin_id: ctx.userId,
    p_admin_aal2: adminAal2,
    p_request_id: input.requestId,
    p_investor_id: input.investorId,
    p_expected_cycle_id: input.cycleId,
    p_bank_reference: input.bankReference,
    p_received_amount_ugx: Number(input.receivedAmountUgx),
    p_received_date: input.receivedDate,
    p_authorized_on: input.authorizedOn,
    p_authorization_method: input.authorizationMethod,
    p_evidence_reference: input.evidenceReference,
    p_verification_notes: input.verificationNotes,
    p_allocations: input.allocations,
    p_identity_verified: true,
    p_split_verified: true,
    p_expected_agreement_hash: input.agreementHash,
    p_agreement_accepted_offline: input.agreementAccepted === "yes",
    p_confirmation: input.confirmation,
    ...(input.receivedAt ? { p_received_at: input.receivedAt } : {}),
  });
  const depositId =
    data && typeof data === "object" && "deposit_id" in data
      ? String(data.deposit_id)
      : null;
  if (error || !depositId) {
    const reason = depositErrorMessage(error);
    console.error("bank_deposit.allocation_failed", {
      requestId: input.requestId,
      code: activationErrorCode(error),
      recognized: reason !== null,
    });
    return reason
      ? fail("deposit_not_allocated", `${reason} No records were changed.`)
      : fail(
          "deposit_not_allocated",
          `The deposit could not be allocated. No records were changed. Contact support with reference ${input.requestId}.`,
          { reference: input.requestId },
        );
  }
  for (const path of [
    "/admin/deposits",
    "/admin/activations",
    "/admin/investments",
    "/admin",
  ])
    revalidatePath(path);
  return ok("Deposit allocated.", {
    depositId,
    replayed:
      data !== null &&
      typeof data === "object" &&
      "replayed" in data &&
      data.replayed === true,
  });
}
