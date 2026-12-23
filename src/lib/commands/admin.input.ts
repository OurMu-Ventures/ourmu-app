import { z } from "zod";

import { cycleDayBounds } from "@/lib/cycle-dates";
import { ugx } from "@/lib/format";
import { isMonthEndMaturity } from "@/lib/maturity";
import { emailSchema } from "@/lib/validation";

// Input schemas for the commands in src/lib/commands/admin.ts. Pure, so tool
// metadata can import them without loading server code.

const required = z.string().trim().min(1);

/** The receiving bank details partners are told to pay into. */
export const bankInstructionsInput = z.object({
  bankName: required.describe("Bank name."),
  accountName: required.describe("Name on the receiving account."),
  accountNumber: required.describe("Receiving account number."),
  instructions: required.describe("Payment instructions shown to partners."),
  branch: z.string().trim().optional().describe("Branch, if any."),
  swiftCode: z.string().trim().optional().describe("SWIFT code, if any."),
});
export type BankInstructionsInput = z.infer<typeof bankInstructionsInput>;

/** An administrator's decision on a partner's request to close their account. */
export const closureResolutionInput = z.object({
  closureId: z.uuid().describe("The closure request."),
  outcome: z
    .enum(["resolved", "declined"])
    .describe("resolved closes the account; declined keeps it active."),
  notes: z.string().trim().optional().describe("Resolution notes."),
});
export type ClosureResolutionInput = z.infer<typeof closureResolutionInput>;

/** The fields of the cycle form, before the cross-field date rules. */
export const cycleFieldsInput = z.object({
  name: z.string().trim().min(3).max(100).describe("Cycle name, 3 to 100 characters."),
  opensAt: z.iso.date().describe("First day partners can invest (Kampala), YYYY-MM-DD."),
  closesAt: z.iso.date().describe("Last day partners can invest (Kampala), YYYY-MM-DD."),
  maturityDate: z.iso
    .date()
    .describe("Maturity date, YYYY-MM-DD: the last day of a month, on or after closesAt."),
  projectedReturnBps: z
    .enum(["2500", "3000"])
    .describe('Projected return in basis points: "2500" (25%) or "3000" (30%).'),
  capacityUgx: z
    .string()
    .trim()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .refine((value) => Number(value) >= 125_000)
    .describe('Capacity in shillings as plain digits, at least 125000, e.g. "50000000".'),
});

/**
 * The cycle form as the commands take it: the fields, the rate as a number,
 * and the two dates turned into Kampala day bounds. Refuses a closing date
 * before the opening date and a maturity date that is not a month end on or
 * after the closing date.
 */
export const cycleInput = cycleFieldsInput.transform((fields, context) => {
  const cycle = {
    ...fields,
    projectedReturnBps: Number(fields.projectedReturnBps),
  };
  const bounds = cycleDayBounds(cycle.opensAt, cycle.closesAt);
  if (!bounds) {
    context.addIssue({
      code: "custom",
      path: ["closesAt"],
      message: "Closing date must be on or after the opening date.",
    });
    return z.NEVER;
  }
  if (!isMonthEndMaturity(cycle.maturityDate)) {
    context.addIssue({
      code: "custom",
      path: ["maturityDate"],
      message: "Maturity date must be the last day of its month.",
    });
    return z.NEVER;
  }
  if (cycle.maturityDate < cycle.closesAt) {
    context.addIssue({
      code: "custom",
      path: ["maturityDate"],
      message: "Maturity date must be on or after the closing date.",
    });
    return z.NEVER;
  }
  return {
    ...cycle,
    opensAt: bounds.opensAt,
    closesAt: bounds.closesAt,
  };
});
export type CycleInput = z.infer<typeof cycleInput>;

/** The one message the cycle form shows for a rejected field. */
export function cycleValidationMessage(error: z.ZodError) {
  const issue = error.issues[0];
  const field = issue?.path[0];
  if (
    issue?.code === "custom" &&
    (field === "closesAt" || field === "maturityDate")
  )
    return issue.message;
  if (field === "name") return "Enter a cycle name of at least 3 characters.";
  if (field === "opensAt") return "Select a valid opening date.";
  if (field === "closesAt") return "Select a valid closing date.";
  if (field === "maturityDate") return "Select a valid maturity date.";
  if (field === "capacityUgx")
    return `Enter a capacity of at least ${ugx(125_000)} with at most two decimal places.`;
  return "Check the cycle details and try again.";
}

/** The cycle form's fields plus the draft cycle they replace. */
export const cycleUpdateFieldsInput = cycleFieldsInput.extend({
  cycleId: z.uuid().describe("The draft cycle to edit."),
});

/** Moving a cycle one step along draft, open, closed, matured. */
export const cycleStatusInput = z.object({
  cycleId: z.uuid().describe("The cycle."),
  status: z
    .enum(["open", "closed", "matured"])
    .describe("The next status: draft to open, open to closed, closed to matured."),
});
export type CycleStatusInput = z.infer<typeof cycleStatusInput>;

/** A new, immutable agreement version, with the publisher's legal attestation. */
export const agreementVersionInput = z.object({
  version: required.describe("Version label."),
  title: required.describe("Agreement title."),
  template: z
    .string()
    .trim()
    .min(500)
    .refine((value) => !/PLACEHOLDER|TBD/i.test(value))
    .describe("The full approved agreement text, at least 500 characters, no placeholders."),
  legalConfirmation: z
    .literal("yes")
    .describe('Must be "yes": legal counsel approved this exact text for publication.'),
});
export type AgreementVersionInput = z.infer<typeof agreementVersionInput>;

/** Who is copied on maturity emails. Addresses are compared in lower case. */
export const maturityEmailSettingsInput = z
  .object({
    contacts: z
      .array(z.string().trim().toLowerCase())
      .describe("Up to 10 team email addresses. May be empty when enabled is false."),
    enabled: z.boolean().describe("Whether the contacts are copied on maturity emails."),
  })
  .refine(
    ({ contacts, enabled }) => {
      const unique = [...new Set(contacts)];
      return !(
        unique.length > 10 ||
        (enabled && unique.length === 0) ||
        unique.some((email) => !z.email().safeParse(email).success)
      );
    },
    {
      path: ["contacts"],
      message:
        "Enter up to 10 valid email addresses; at least one is required when enabled.",
    },
  );
export type MaturityEmailSettingsInput = z.infer<
  typeof maturityEmailSettingsInput
>;

/** One job in the queue. */
export const jobInput = z.object({
  jobId: z.uuid().describe("The job."),
});
export type JobInput = z.infer<typeof jobInput>;

/** The administrator's finding on an email whose delivery is unknown. */
export const jobReconciliationInput = z.object({
  jobId: z.uuid().describe("The job awaiting reconciliation."),
  outcome: z
    .enum(["confirmed_delivered", "authorize_resend"])
    .describe(
      "confirmed_delivered: the email provider shows it was sent. authorize_resend: it was not, send it again.",
    ),
  notes: z.string().trim().max(500).optional().describe("Notes for the audit entry."),
});
export type JobReconciliationInput = z.infer<typeof jobReconciliationInput>;

/** Releasing the welcome campaign to the audience the administrator reviewed. */
export const campaignReleaseInput = z.object({
  expectedCount: z
    .number()
    .int()
    .min(1)
    .max(500)
    .describe("The recipient total from the announcement status, exactly as read."),
});
export type CampaignReleaseInput = z.infer<typeof campaignReleaseInput>;

/** Accepting a staged production import. */
export const importAcceptanceInput = z.object({
  batchId: z.uuid().describe("The staged import batch."),
  confirmation: z.literal("ACCEPT IMPORT").describe("Must be exactly ACCEPT IMPORT."),
});
export type ImportAcceptanceInput = z.infer<typeof importAcceptanceInput>;

/** Linking a legacy partner's history to a new login. */
export const legacyPartnerLinkInput = z.object({
  partnerId: z.uuid().describe("The legacy partner, not yet linked to a login."),
  email: emailSchema.describe("The partner's verified email address, used as their login."),
  phone: z.string().trim().optional().describe("Phone number, if known."),
  confirmation: z.literal("LINK PARTNER").describe("Must be exactly LINK PARTNER."),
});
export type LegacyPartnerLinkInput = z.infer<typeof legacyPartnerLinkInput>;
