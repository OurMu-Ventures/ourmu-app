import { z } from "zod";

// Input schemas for the commands in src/lib/commands/investment-accounts.ts.
// Pure, so tool metadata can import them without loading server code.

/** Open, rename or archive one of the partner's own investment accounts. */
export const investmentAccountInput = z.object({
  accountId: z
    .union([z.uuid(), z.literal("")])
    .describe("The account to rename or archive. Empty opens a new account."),
  name: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe("Account name, 1 to 80 characters. Required even when archiving."),
  archive: z.boolean().describe("true archives the account."),
});
export type InvestmentAccountInput = z.infer<typeof investmentAccountInput>;

/** Move one of the partner's investments to another of their open accounts. */
export const moveInvestmentInput = z.object({
  investmentId: z
    .uuid()
    .describe("One of the caller's own reserved or active investments."),
  fromAccountId: z
    .uuid()
    .describe("The account the investment is in now."),
  toAccountId: z.uuid().describe("One of the caller's own open accounts."),
  requestId: z
    .uuid()
    .describe(
      "A new random UUID for this move. Repeating it replays the same move.",
    ),
});
export type MoveInvestmentInput = z.infer<typeof moveInvestmentInput>;
