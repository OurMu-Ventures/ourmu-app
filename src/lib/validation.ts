import { z } from "zod";
import { DEFAULT_INVESTMENT_LIMIT_UGX } from "@/lib/investment-limits";

export const MIN_INVESTMENT_UGX = 125_000;
// Whole shillings without grouping commas.
export const INVESTMENT_AMOUNT_PATTERN = /^\d+$/;

const phone = z.string().trim().min(7).max(30);
export const emailSchema = z
  .string()
  .trim()
  .transform((value) => value.toLowerCase())
  .pipe(z.email());

export const applicationSchema = z.object({
  legalName: z.string().trim().min(3).max(120),
  email: emailSchema,
  phone,
  dateOfBirth: z.iso.date(),
  nin: z.string().trim().min(8).max(32),
  address: z.string().trim().min(5).max(300),
  district: z.string().trim().min(2).max(100),
  country: z.string().trim().min(2).max(100),
  consent: z.literal("yes"),
});

export const invitationSchema = z.object({
  email: emailSchema.describe("The email address to invite."),
});
export const nextOfKinSchema = z.object({
  legalName: z.string().trim().min(3).max(120).describe("Full legal name."),
  relationship: z
    .string()
    .trim()
    .min(2)
    .max(80)
    .describe("Relationship to the account holder."),
  phone: phone.describe("Phone number, 7 to 30 characters."),
  email: z
    .union([emailSchema, z.literal("")])
    .describe("Email address, or an empty string for none."),
  address: z.string().trim().min(5).max(300).describe("Postal address."),
});
export const investmentRequestSchemaForLimit = (limitUgx: number) =>
  z.object({
    cycleId: z.uuid(),
    agreementVersionId: z.union([z.uuid(), z.literal("")]).optional(),
    principalUgx: z
      .string()
      .trim()
      .regex(INVESTMENT_AMOUNT_PATTERN)
      .refine(
        (value) =>
          Number.isFinite(Number(value)) &&
          Number(value) >= MIN_INVESTMENT_UGX &&
          Number(value) <= limitUgx,
      ),
    agreementAccepted: z.literal("yes"),
  });
export const investmentRequestSchema = investmentRequestSchemaForLimit(
  DEFAULT_INVESTMENT_LIMIT_UGX,
);

export const activationSchema = z.object({
  investmentId: z.uuid(),
  bankReference: z
    .string()
    .trim()
    .min(3)
    .max(120)
    .describe("The reference on the bank record."),
  receivedAmountUgx: z
    .string()
    .trim()
    .regex(/^\d+(?:\.\d{1,8})?$/)
    .refine((value) => Number(value) > 0)
    .describe("The amount received, as digits. Must equal the reserved principal."),
  receivedDate: z.iso
    .date()
    .describe("The Uganda calendar date the payment was received."),
  paidBeforeReason: z
    .string()
    .trim()
    .min(10)
    .max(500)
    .optional()
    .describe("Only if paid before the reservation date: why. Audited."),
  confirmation: z.literal("ACTIVATE"),
});

export const maturityChoiceSchema = z.enum([
  "withdraw_all",
  "withdraw_roi_reinvest_principal",
  "reinvest_all",
]);

export const payoutChannelSchema = z.enum(["bank", "mobile_money"]);

// A payout destination is saved for future use. The account reference is
// encrypted at the application layer; only the last four are displayable.
export const payoutDestinationSchema = z.object({
  channel: payoutChannelSchema,
  providerLabel: z.string().trim().min(2).max(80),
  accountName: z.string().trim().min(3).max(120),
  accountReference: z.string().trim().min(3).max(64),
});

export const maturityInstructionSchema = z
  .object({
    requestedWithdrawalUgx: z.string().trim().optional(),
    investmentId: z.uuid(),
    choice: maturityChoiceSchema,
    // Present when the choice involves a payout: either a saved destination
    // or a new one plus an explicit confirmation on submission.
    payoutDestinationId: z.union([z.uuid(), z.literal("")]).optional(),
    ...payoutDestinationSchema.partial().shape,
    destinationConfirmed: z.union([z.literal("yes"), z.literal("")]).optional(),
    // Present when the choice involves reinvestment: evidence of the displayed
    // destination cycle plus acceptance of its displayed agreement. The server
    // assigns the cycle open at submission time; stale previews must be
    // reviewed and re-accepted.
    targetCycleId: z.union([z.uuid(), z.literal("")]).optional(),
    expectedAgreementVersionId: z.union([z.uuid(), z.literal("")]).optional(),
    agreementAccepted: z.union([z.literal("yes"), z.literal("")]).optional(),
  })
  .superRefine((input, ctx) => {
    if (
      input.choice === "withdraw_roi_reinvest_principal" &&
      (!input.requestedWithdrawalUgx ||
        !/^\d+(?:\.\d{1,2})?$/.test(input.requestedWithdrawalUgx) ||
        !Number.isFinite(Number(input.requestedWithdrawalUgx)))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["requestedWithdrawalUgx"],
        message: "Enter an amount to withdraw with up to two decimal places.",
      });
    }
  });

export function maturityInstructionValidationMessage(
  error: z.ZodError,
): string {
  const fields = new Set(error.issues.map((issue) => issue.path[0]));
  if (fields.has("choice")) return "Choose one of the three maturity options.";
  if (fields.has("requestedWithdrawalUgx"))
    return "Enter an amount to withdraw with up to two decimal places.";

  const payoutLabels = [
    ["channel", "payment channel"],
    ["providerLabel", "bank or network"],
    ["accountName", "account name"],
    ["accountReference", "account number or wallet"],
    ["payoutDestinationId", "saved payout destination"],
  ] as const;
  const invalidPayoutFields = payoutLabels
    .filter(([field]) => fields.has(field))
    .map(([, label]) => label);
  if (invalidPayoutFields.length)
    return `Complete or correct these payout details: ${invalidPayoutFields.join(", ")}.`;

  if (fields.has("targetCycleId") || fields.has("agreementAccepted"))
    return "Accept the displayed reinvestment agreement to record this choice.";
  if (fields.has("destinationConfirmed"))
    return "Confirm the payout destination before submitting.";
  return "Check the maturity form and try again.";
}

export const maturityFulfillmentSchema = z.object({
  instructionId: z.uuid(),
  // Optional: cycles with a recorded actual return derive it server-side.
  actualRoiUgx: z
    .string()
    .trim()
    .regex(/^\d+(?:\.\d{1,8})?$/)
    .refine((value) => Number(value) >= 0)
    .optional(),
  payoutReference: z.string().trim().max(120).optional(),
  destinationVerified: z.union([z.literal("yes"), z.literal("")]).optional(),
  confirmation: z.literal("yes"),
  intent: z.enum(["propose", "complete"]),
});

export const maturityConfirmSchema = z.object({ instructionId: z.uuid() });

export const maturityReopenSchema = z.object({
  instructionId: z.uuid(),
  notes: z.string().trim().min(10).max(1000),
});

export const standingTermsSchema = z.object({
  agreementVersionId: z.uuid(),
});

export type ActionState = {
  ok: boolean;
  message: string;
  fieldErrors?: Record<string, string[]>;
  sensitiveAction?: {
    url: string;
    label: string;
  };
};
export const initialActionState: ActionState = { ok: false, message: "" };
