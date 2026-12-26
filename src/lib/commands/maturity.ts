import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { cycleActualReturnUgx } from "@/lib/actual-returns";
import type { AdminCtx, InvestorCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import type { Database, Json } from "@/lib/database.types";
import { publicError, toBytea } from "@/lib/db";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import { canChooseMaturity } from "@/lib/investments";
import { customWithdrawalError } from "@/lib/maturity";
import { encryptPayoutReference } from "@/lib/security/crypto";
import type { standingTermsSchema } from "@/lib/validation";

import type {
  MaturityChoiceInput,
  MaturityConfirmInput,
  MaturityFulfillmentInput,
  MaturityReopenInput,
} from "@/lib/commands/maturity.input";

export {
  maturityChoiceInput,
  maturityConfirmInput,
  maturityFulfillmentInput,
  maturityProcessingInput,
  maturityReopenInput,
} from "@/lib/commands/maturity.input";
export { standingTermsSchema as standingTermsInput } from "@/lib/validation";

// Commands behind src/actions/maturity.ts.

/**
 * Records the caller's standing authorization to reinvest unanswered
 * maturities under one approved agreement version. This is an agreement
 * acceptance: it stores the caller's user agent and IP fingerprint.
 */
export async function acceptStandingTerms(
  ctx: InvestorCtx,
  input: z.infer<typeof standingTermsSchema>,
): Promise<CommandResult<{ agreementVersionId: string }>> {
  const evidence = await ctx.evidence();
  const admin = ctx.db;
  const { error } = await admin.rpc("accept_standing_reinvest_terms", {
    p_investor_id: ctx.userId,
    p_agreement_version_id: input.agreementVersionId,
    p_user_agent: evidence.userAgent,
    p_ip_fingerprint: evidence.ipFingerprint,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "standing_terms_not_accepted",
      publicError(error, "The standing terms could not be accepted."),
    );
  revalidatePath("/profile");
  return ok(
    "Standing reinvest terms accepted. Unanswered maturities covered by these exact terms may be reinvested automatically.",
    { agreementVersionId: input.agreementVersionId },
  );
}

/** Withdraws the caller's standing reinvest authorization. */
export async function revokeStandingTerms(
  ctx: InvestorCtx,
): Promise<CommandResult> {
  const admin = ctx.db;
  const { error } = await admin.rpc("revoke_standing_reinvest_authorization", {
    p_investor_id: ctx.userId,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "standing_terms_not_revoked",
      publicError(error, "Revocation failed."),
    );
  revalidatePath("/profile");
  return ok("Standing reinvest authorization revoked.");
}

export function involvesPayout(choice: string) {
  return (
    choice === "withdraw_all" || choice === "withdraw_roi_reinvest_principal"
  );
}

/** A choice that reinvests records an agreement acceptance. */
export function involvesReinvestment(choice: string) {
  return (
    choice === "withdraw_roi_reinvest_principal" || choice === "reinvest_all"
  );
}

/**
 * Records or revises the caller's choice for one of their matured
 * investments. A choice that reinvests is an agreement acceptance: it stores
 * the caller's user agent and IP fingerprint. Dobolo (reinvest_all) activates
 * in the same transaction, or stays pending and flagged when a check fails. A new payout destination is
 * encrypted and saved before the choice is recorded.
 */
export async function submitMaturityInstruction(
  ctx: InvestorCtx,
  input: MaturityChoiceInput,
  expectedState?: Json,
): Promise<CommandResult<{ instructionId: string | null }>> {
  if (
    ctx.channel === "mcp" &&
    involvesReinvestment(input.choice) &&
    !expectedState
  )
    return fail("confirmation_required", "Confirm the maturity choice again.");
  const admin = ctx.db;
  const { data: investment } = await admin
    .from("investments")
    .select(
      "status,record_origin,payout_basis,offline_settlement_id,principal_ugx,projected_return_ugx,investment_cycles(actual_return_bps),maturity_instructions!maturity_instructions_investment_id_fkey(status)",
    )
    .eq("id", input.investmentId)
    .eq("investor_id", ctx.userId)
    .maybeSingle();
  if (
    !investment ||
    !canChooseMaturity(investment, investment.maturity_instructions?.status)
  )
    return fail(
      "investment_not_matured",
      "This investment is not available for withdrawal or reinvestment.",
    );
  if (
    investment.maturity_instructions &&
    investment.maturity_instructions.status !== "requested"
  )
    return fail(
      "choice_locked",
      "This choice is already being processed and can no longer be revised.",
    );
  const actualReturnBps = investment.investment_cycles?.actual_return_bps;
  if (involvesReinvestment(input.choice) && actualReturnBps == null)
    return fail(
      "actual_return_pending",
      "Reinvestment is available once the actual return is recorded.",
    );
  if (input.choice === "withdraw_roi_reinvest_principal" && actualReturnBps != null) {
    const returnUgx = cycleActualReturnUgx(investment.principal_ugx, actualReturnBps);
    const message = customWithdrawalError(
      input.requestedWithdrawalUgx ?? "",
      Number(investment.principal_ugx) + returnUgx,
      effectiveInvestmentLimit(ctx.profile.investment_limit_ugx),
    );
    if (message) return fail("withdrawal_amount_invalid", message);
  }
  if (involvesReinvestment(input.choice) && !input.expectedAgreementVersionId)
    return fail(
      "agreement_not_reviewed",
      "Reload this page to review and accept the current reinvestment agreement.",
    );
  const evidence = await ctx.evidence();

  let payoutDestinationId: string | null = null;
  let newDestination: Json | undefined;
  if (involvesPayout(input.choice)) {
    if (input.destinationConfirmed !== "yes")
      return fail(
        "destination_not_confirmed",
        "Confirm the payout destination before submitting.",
      );
    if (input.payoutDestinationId) {
      const { data: saved } = await admin
        .from("payout_destinations")
        .select("id")
        .eq("id", input.payoutDestinationId)
        .eq("investor_id", ctx.userId)
        .eq("is_active", true)
        .maybeSingle();
      if (!saved)
        return fail(
          "destination_unavailable",
          "The selected payout destination is not available.",
        );
      payoutDestinationId = saved.id;
    } else {
      if (
        !input.channel ||
        !input.providerLabel ||
        !input.accountName ||
        !input.accountReference
      )
        return fail(
          "destination_incomplete",
          "Enter a complete bank or mobile money destination and confirm it.",
        );
      let envelope: ReturnType<typeof encryptPayoutReference>;
      try {
        envelope = encryptPayoutReference(input.accountReference);
      } catch {
        return fail(
          "account_reference_invalid",
          "The account reference is invalid.",
        );
      }
      // Destinations are immutable once saved: a repeat submission of the
      // same account reuses the existing row as-is and never rewrites what
      // a locked instruction points at.
      const { data: existing } = await admin
        .from("payout_destinations")
        .select("id,channel,provider_label,account_name")
        .eq("investor_id", ctx.userId)
        .eq("account_ref_fingerprint", toBytea(envelope.fingerprint))
        .maybeSingle();
      if (existing) {
        // The account number matches a saved destination, but the bank,
        // network, or account name must also match: the row is immutable,
        // so mismatched details are rejected rather than silently swapped.
        if (
          existing.channel !== input.channel ||
          existing.provider_label !== input.providerLabel ||
          existing.account_name !== input.accountName
        )
          return fail(
            "destination_details_differ",
            "That account number is saved with different bank or account details. Select the saved destination or correct the details.",
          );
        payoutDestinationId = existing.id;
      } else {
        const destinationInput = {
          investor_id: ctx.userId,
          channel: input.channel,
          provider_label: input.providerLabel,
          account_name: input.accountName,
          account_ref_ciphertext: toBytea(envelope.ciphertext),
          account_ref_iv: toBytea(envelope.iv),
          account_ref_auth_tag: toBytea(envelope.authTag),
          account_ref_fingerprint: toBytea(envelope.fingerprint),
          account_last_four: envelope.lastFour,
          key_version: envelope.keyVersion,
          is_active: true,
        };
        if (expectedState) {
          newDestination = destinationInput;
        } else {
          const { data: destination, error: destinationError } = await admin
            .from("payout_destinations")
            .insert(destinationInput)
            .select("id")
            .single();
          if (destinationError || !destination)
            return fail(
              "destination_not_saved",
              "The payout destination could not be saved.",
            );
          payoutDestinationId = destination.id;
        }
      }
    }
  }

  let targetCycleId: string | null = null;
  if (involvesReinvestment(input.choice)) {
    // The cycle is assigned automatically when the choice is recorded; the
    // submitted identifiers are evidence of the displayed terms.
    if (input.agreementAccepted !== "yes")
      return fail(
        "agreement_not_accepted",
        "Accept the displayed reinvestment agreement to record this choice.",
      );
    if (!input.targetCycleId)
      return fail(
        "reinvestment_unavailable",
        "Reinvestment is unavailable; no eligible cycle is open. Full withdrawal remains available.",
      );
    targetCycleId = input.targetCycleId;
  }

  // The RPC accepts null for the uninvolved leg; the generated Args type
  // marks these uuid params as required strings, hence the narrow cast.
  // The server resolves the reinvestment cycle open at submission time and
  // treats the submitted identifiers as evidence of the displayed terms.
  const args: Database["public"]["Functions"]["submit_maturity_instruction"]["Args"] =
    {
      p_investor_id: ctx.userId,
      p_investment_id: input.investmentId,
      p_choice: input.choice,
      p_custom_split: input.choice === "withdraw_roi_reinvest_principal",
      p_requested_withdrawal_ugx: (input.choice ===
      "withdraw_roi_reinvest_principal"
        ? Number(input.requestedWithdrawalUgx)
        : null) as unknown as number,
      p_target_cycle_id: targetCycleId as unknown as string,
      p_payout_destination_id: payoutDestinationId as unknown as string,
      p_agreement_accepted: input.agreementAccepted === "yes",
      p_destination_confirmed: input.destinationConfirmed === "yes",
      p_request_id: ctx.newRequestId(),
      p_user_agent: evidence.userAgent,
      p_ip_fingerprint: evidence.ipFingerprint,
      p_expected_agreement_version_id: (involvesReinvestment(input.choice)
        ? input.expectedAgreementVersionId
        : null) as unknown as string,
      p_expected_amount_basis: input.expectedReturnBasis,
      p_expected_actual_return_bps: (input.expectedActualReturnBps ??
        null) as unknown as number,
    };
  const { data, error } = expectedState
    ? await admin.rpc("submit_confirmed_maturity_instruction", {
        ...args,
        p_expected_instruction: expectedState,
        ...(newDestination ? { p_new_destination: newDestination } : {}),
      })
    : await admin.rpc("submit_maturity_instruction", args);
  if (error?.code === "40001" && expectedState)
    return fail(
      "maturity_choice_changed",
      "The maturity choice changed. Review the latest choice and request a new confirmation code.",
    );
  if (error)
    return fail(
      "maturity_choice_not_saved",
      publicError(error, "The maturity choice could not be saved."),
    );
  revalidatePath(`/investments/${input.investmentId}`);
  revalidatePath("/investments");
  revalidatePath("/dashboard");
  revalidatePath("/admin/maturities");
  const instructionId = typeof data === "string" ? data : null;
  if (input.choice === "reinvest_all" && instructionId) {
    const { data: outcome } = await admin
      .from("maturity_instructions")
      .select("status,needs_resolution")
      .eq("id", instructionId)
      .eq("investor_id", ctx.userId)
      .maybeSingle();
    if (outcome?.status === "fulfilled")
      return ok(
        "Your reinvestment is active. Your receipt will follow by email.",
        { instructionId },
      );
    if (outcome?.needs_resolution)
      return ok(
        "Your choice is recorded, but your reinvestment is not active yet. Our team needs to review it first. You can revise your choice until they begin processing.",
        { instructionId },
      );
  }
  return ok(
    "Your instructions have been recorded. No further action is needed now. You can revise your choice until our team begins processing.",
    { instructionId },
  );
}

/** Locks a requested instruction: the partner can no longer revise it. */
export async function beginMaturityProcessing(
  ctx: AdminCtx,
  input: { instructionId: string },
): Promise<CommandResult<{ instructionId: string }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { error } = await admin.rpc("begin_maturity_instruction_processing", {
    p_admin_id: ctx.userId,
    p_instruction_id: input.instructionId,
    p_admin_aal2: aal2,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "processing_not_begun",
      publicError(error, "Processing could not begin."),
    );
  revalidatePath("/admin/maturities");
  return ok("Processing begun. The partner can no longer revise this choice.", {
    instructionId: input.instructionId,
  });
}

/** What fulfill_maturity_instruction answers. */
export type MaturityFulfillmentOutcome = {
  instruction_id?: string;
  held?: boolean;
  reason?: string;
  pending_partner_confirmation?: boolean;
  already_pending_partner_confirmation?: boolean;
  already_accepted?: boolean;
  already_fulfilled?: boolean;
  fulfilled?: boolean;
  proposed_actual_roi_ugx?: number;
  proposed_payout_ugx?: number;
  proposed_reinvest_ugx?: number;
  actual_payout_ugx?: number;
  actual_reinvest_ugx?: number;
  reinvestment_id?: string | null;
};

/**
 * Proposes revised amounts to the partner, or completes the instruction:
 * records the payout and creates the reinvested placement in one database
 * transaction. The database decides which; `outcome` says what happened.
 */
export async function fulfillMaturityInstruction(
  ctx: AdminCtx,
  input: MaturityFulfillmentInput,
): Promise<CommandResult<{ outcome: MaturityFulfillmentOutcome | null }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { data, error } = await admin.rpc("fulfill_maturity_instruction", {
    p_admin_id: ctx.userId,
    p_instruction_id: input.instructionId,
    // Null lets the database apply the cycle's recorded actual return; a
    // submitted amount must match it (stale pages are rejected).
    p_actual_roi_ugx: (input.actualRoiUgx
      ? Number(input.actualRoiUgx)
      : null) as unknown as number,
    p_payout_reference: input.payoutReference?.trim() || "",
    p_confirmation: input.intent === "propose" ? "PROPOSE" : "FULFILL",
    p_admin_aal2: aal2,
    p_request_id: ctx.newRequestId(),
    p_destination_verified: input.destinationVerified === "yes",
  });
  if (error)
    return fail(
      "fulfillment_failed",
      publicError(error, "Fulfillment failed. No records were moved."),
    );
  revalidatePath("/admin/maturities");
  revalidatePath("/admin/investments");
  const outcome = data as MaturityFulfillmentOutcome | null;
  if (outcome?.held)
    return ok(
      `Held for resolution: ${outcome.reason ?? "destination unavailable"}. Reopen it with notes so the partner can revise and re-confirm. No placement was created.`,
      { outcome },
    );
  if (outcome?.pending_partner_confirmation)
    return ok(
      outcome.already_pending_partner_confirmation
        ? "These amounts are already awaiting partner confirmation. No additional notification was sent. Nothing was paid or reinvested."
        : "The actual return differs from the projection, so the new amounts are pending partner confirmation. Nothing was paid or reinvested yet.",
      { outcome },
    );
  if (outcome?.already_accepted)
    return ok(
      "These amounts are already accepted. Review completion to finish the instruction. Nothing was paid or reinvested.",
      { outcome },
    );
  return ok("Maturity instruction fulfilled atomically.", { outcome });
}

/** The caller accepts the revised amounts proposed for their instruction. */
export async function confirmMaturityAmounts(
  ctx: InvestorCtx,
  input: MaturityConfirmInput,
): Promise<CommandResult<{ instructionId: string }>> {
  const admin = ctx.db;
  const { error } = await admin.rpc("confirm_maturity_amounts", {
    p_investor_id: ctx.userId,
    p_instruction_id: input.instructionId,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "amounts_not_confirmed",
      publicError(error, "The confirmation could not be recorded."),
    );
  revalidatePath(`/investments`);
  revalidatePath("/dashboard");
  revalidatePath("/admin/maturities");
  return ok(
    "Amounts confirmed. An admin will now complete the payout and reinvestment.",
    { instructionId: input.instructionId },
  );
}

/** Returns a held instruction to the partner, with notes, for revision. */
export async function reopenMaturityInstruction(
  ctx: AdminCtx,
  input: MaturityReopenInput,
): Promise<CommandResult<{ instructionId: string }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { error } = await admin.rpc("reopen_maturity_instruction", {
    p_admin_id: ctx.userId,
    p_instruction_id: input.instructionId,
    p_notes: input.notes,
    p_admin_aal2: aal2,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "instruction_not_reopened",
      publicError(error, "The instruction could not be reopened."),
    );
  revalidatePath("/admin/maturities");
  return ok("Instruction reopened. The partner can now revise and re-confirm.", {
    instructionId: input.instructionId,
  });
}
