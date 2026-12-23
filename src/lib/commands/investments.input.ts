import { z } from "zod";

import { INVESTMENT_AMOUNT_PATTERN } from "@/lib/validation";

// Input schemas for the commands in src/lib/commands/investments.ts. Pure, so
// tool metadata can import them without loading server code.

/** A partner's own display name for one of their investments. */
export const renameInvestmentInput = z.object({
  investmentId: z.uuid().describe("One of the caller's own investments."),
  alias: z
    .string()
    .trim()
    .max(80)
    .describe("The new name, at most 80 characters. Empty clears it."),
});
export type RenameInvestmentInput = z.infer<typeof renameInvestmentInput>;

/**
 * Reserve an investment and accept the cycle's agreement. The amount is
 * checked again against the caller's own limit inside the command.
 */
export const reserveInvestmentInput = z.object({
  accountId: z
    .uuid()
    .describe("One of the caller's own open investment accounts."),
  cycleId: z
    .uuid()
    .describe("The open cycle, from partner_get_investment_opportunity."),
  agreementVersionId: z
    .uuid()
    .describe("The agreement version being accepted, from the same tool."),
  principalUgx: z
    .string()
    .trim()
    .regex(INVESTMENT_AMOUNT_PATTERN)
    .describe('Whole shillings as digits only, for example "500000".'),
  agreementAccepted: z
    .literal("yes")
    .describe(
      'Must be "yes": the account holder has read and accepts this agreement.',
    ),
});
export type ReserveInvestmentInput = z.infer<typeof reserveInvestmentInput>;

/** Cancel one of the caller's own pending reservations. */
export const cancelInvestmentInput = z.object({
  investmentId: z.uuid().describe("One of the caller's own pending reservations."),
});

/** Expire a pending reservation (administrator). */
export const expireInvestmentInput = z.object({
  investmentId: z.uuid().describe("The pending portal reservation to expire."),
  confirmation: z.literal("EXPIRE").describe("Type EXPIRE exactly."),
});

/** One investment agreement document, by the id of its acceptance record. */
export const agreementDocumentInput = z.object({
  agreementId: z
    .uuid()
    .describe("The agreement id an investment record shows (agreement.id)."),
});
