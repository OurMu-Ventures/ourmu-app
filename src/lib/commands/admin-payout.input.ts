import { z } from "zod";

import { payoutDestinationSchema } from "@/lib/validation";

// Input schema for the command in src/lib/commands/admin-payout.ts. Pure, so
// tool metadata can import it without loading server code. The rules are the
// ones the form in Admin → Maturity instructions has always been checked with.

const destination = payoutDestinationSchema.shape;

/** A payout destination an administrator verified offline for a partner. */
export const adminPayoutDestinationInput = payoutDestinationSchema
  .omit({ accountReference: true })
  .extend({
    providerLabel: destination.providerLabel.describe("The bank or network."),
    accountName: destination.accountName.describe("The name on the account."),
    instructionId: z
      .uuid()
      .describe("A requested maturity instruction that pays out."),
    referenceSource: z
      .enum(["profile_phone", "manual"])
      .describe(
        "profile_phone uses the partner's phone on file (mobile money only); manual uses accountReference.",
      ),
    accountReference: z
      .string()
      .trim()
      .max(64)
      .describe(
        "The account or wallet number for manual; empty for profile_phone. Stored encrypted.",
      ),
    verificationMethod: z
      .enum(["phone", "email", "in_person"])
      .describe("How it was verified with the partner."),
    offlineVerified: z
      .literal("yes")
      .describe('"yes": verified with the partner outside the portal.'),
  })
  .superRefine((input, ctx) => {
    if (
      input.referenceSource === "profile_phone" &&
      input.channel !== "mobile_money"
    )
      ctx.addIssue({
        code: "custom",
        path: ["referenceSource"],
        message: "Use an entered account reference for bank payouts.",
      });
    if (input.referenceSource === "manual" && input.accountReference.length < 3)
      ctx.addIssue({
        code: "custom",
        path: ["accountReference"],
        message: "Enter the payout account reference.",
      });
  });
export type AdminPayoutDestinationInput = z.infer<
  typeof adminPayoutDestinationInput
>;
