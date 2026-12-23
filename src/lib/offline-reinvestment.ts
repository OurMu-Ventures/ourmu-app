import { z } from "zod";

// The field descriptions are what an agent reads; forms ignore them. Kept
// short: every connected agent loads them with the tool list.
const fromReview = "From the review.";
const attested = 'Must be "yes".';

export const offlineReinvestmentSchema = z.object({
  investmentId: z.uuid(),
  cycleId: z.uuid().describe(fromReview),
  agreementHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .describe(fromReview),
  targetMaturityDate: z.iso.date().describe(fromReview),
  targetReturnBps: z.coerce
    .number()
    .int()
    .min(0)
    .max(100000)
    .describe(fromReview),
  amount: z
    .string()
    .regex(/^\d+(?:\.\d{1,2})?$/)
    .describe(fromReview),
  authorizedOn: z.iso
    .date()
    .describe("Uganda date the partner gave the authorization."),
  method: z.enum(["signed_document", "recorded_call", "in_person"]),
  evidenceReference: z
    .string()
    .trim()
    .min(5)
    .max(500)
    .describe("Where the retained evidence is kept."),
  verificationNotes: z
    .string()
    .trim()
    .min(10)
    .max(2000)
    .describe("What was checked, and how."),
  identityVerified: z.literal("yes").describe(attested),
  settlementChecked: z.literal("yes").describe(attested),
  agreementAccepted: z.literal("yes").describe(attested),
});

export const offlineCompletionSchema = z.object({
  authorizationId: z.uuid(),
  confirmation: z.literal("REINVEST"),
});
