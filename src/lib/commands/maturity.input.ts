import { z } from "zod";

import {
  maturityConfirmSchema,
  maturityFulfillmentSchema,
  maturityInstructionSchema,
  maturityReopenSchema,
} from "@/lib/validation";

// Input schemas for the commands in src/lib/commands/maturity.ts. Pure, so
// tool metadata can import them without loading server code. Each is the
// schema the form has always been checked with (from src/lib/validation.ts)
// with a description on every field; the rules themselves are unchanged.

const instruction = maturityInstructionSchema.shape;

/**
 * A partner's maturity choice. The form sends the two `expected…` values as
 * hidden fields (what the page displayed); the Server Action checks them
 * itself, with its own message, before it calls the command.
 */
export const maturityChoiceInput = maturityInstructionSchema
  .safeExtend({
    investmentId: instruction.investmentId.describe(
      "The caller's own matured investment.",
    ),
    choice: instruction.choice.describe(
      "withdraw_all pays out everything; withdraw_roi_reinvest_principal withdraws requestedWithdrawalUgx and reinvests the rest.",
    ),
    requestedWithdrawalUgx: instruction.requestedWithdrawalUgx.describe(
      "Only for withdraw_roi_reinvest_principal: the amount to withdraw, at most two decimals.",
    ),
    payoutDestinationId: instruction.payoutDestinationId.describe(
      "A saved destination of the caller. Empty to give a new one in the next four fields.",
    ),
    channel: instruction.channel.describe("New payout destination."),
    providerLabel: instruction.providerLabel.describe("Its bank or network."),
    accountName: instruction.accountName.describe("The name on the account."),
    accountReference: instruction.accountReference.describe(
      "Its account or wallet number. Saved encrypted.",
    ),
    destinationConfirmed: instruction.destinationConfirmed.describe(
      '"yes" for choices that pay out: the account holder confirms the destination.',
    ),
    targetCycleId: instruction.targetCycleId.describe(
      "Choices that reinvest: maturity.reinvestment_cycle.id as read.",
    ),
    expectedAgreementVersionId: instruction.expectedAgreementVersionId.describe(
      "Choices that reinvest: that cycle's agreement_version_id as read.",
    ),
    agreementAccepted: instruction.agreementAccepted.describe(
      '"yes" for choices that reinvest: the account holder has read and accepts that agreement.',
    ),
    expectedReturnBasis: z
      .enum(["actual", "projected"])
      .describe("returns.basis as read. A stale value is refused."),
    expectedActualReturnBps: z
      .number()
      .int()
      .min(0)
      .max(999_999)
      .nullable()
      .optional()
      .describe(
        "returns.actual_return_bps as read when the basis is actual; leave out when projected.",
      ),
  })
  .superRefine((input, ctx) => {
    if (
      (input.expectedReturnBasis === "actual") !==
      (input.expectedActualReturnBps != null)
    )
      ctx.addIssue({
        code: "custom",
        path: ["expectedActualReturnBps"],
        message:
          "Give the recorded rate when the basis is actual, and leave it out when the basis is projected.",
      });
  });
export type MaturityChoiceInput = z.infer<typeof maturityChoiceInput>;

/** An administrator locks a requested instruction for processing. */
export const maturityProcessingInput = z.object({
  instructionId: z.uuid().describe("The maturity instruction to lock."),
});

const fulfillment = maturityFulfillmentSchema.shape;

/** An administrator proposes revised amounts or completes an instruction. */
export const maturityFulfillmentInput = maturityFulfillmentSchema.extend({
  instructionId: fulfillment.instructionId.describe(
    "The maturity instruction, already in processing.",
  ),
  actualRoiUgx: fulfillment.actualRoiUgx.describe(
    "The actual return in UGX, from the fulfillment preview.",
  ),
  payoutReference: fulfillment.payoutReference.describe(
    "The transfer's reference, when anything is paid out.",
  ),
  destinationVerified: fulfillment.destinationVerified.describe(
    '"yes" when anything is paid out: the revealed destination was checked against the transfer.',
  ),
  confirmation: fulfillment.confirmation.describe(
    '"yes": the amounts in the fulfillment preview were reviewed.',
  ),
  intent: fulfillment.intent.describe(
    "From the preview: propose sends revised amounts to the partner; complete settles.",
  ),
});
export type MaturityFulfillmentInput = z.infer<typeof maturityFulfillmentInput>;

/** A partner confirms the revised amounts an administrator proposed. */
export const maturityConfirmInput = maturityConfirmSchema.extend({
  instructionId: maturityConfirmSchema.shape.instructionId.describe(
    "The caller's own maturity instruction.",
  ),
});
export type MaturityConfirmInput = z.infer<typeof maturityConfirmInput>;

/** An administrator returns a held instruction to the partner. */
export const maturityReopenInput = maturityReopenSchema.extend({
  instructionId: maturityReopenSchema.shape.instructionId.describe(
    "The held maturity instruction.",
  ),
  notes: maturityReopenSchema.shape.notes.describe(
    "What the partner must change. The partner sees this text.",
  ),
});
export type MaturityReopenInput = z.infer<typeof maturityReopenInput>;
