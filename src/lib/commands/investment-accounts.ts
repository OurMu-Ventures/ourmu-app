import { revalidatePath } from "next/cache";

import type { InvestorCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";

import type {
  InvestmentAccountInput,
  MoveInvestmentInput,
} from "@/lib/commands/investment-accounts.input";

export {
  investmentAccountInput,
  moveInvestmentInput,
} from "@/lib/commands/investment-accounts.input";

// Commands behind src/actions/investment-accounts.ts.

const saveFailures: Record<string, { code: string; message: string }> = {
  "partner unavailable": {
    code: "partner_unavailable",
    message: "Your partner access is unavailable. Refresh or contact support.",
  },
  "investment account unavailable": {
    code: "account_unavailable",
    message:
      "This account is unavailable or has been archived. Refresh and choose an active account.",
  },
  "Main Account cannot be archived": {
    code: "main_account_cannot_be_archived",
    message: "Main Account must stay open. You can rename it instead.",
  },
  "account has outstanding investments": {
    code: "account_has_outstanding_investments",
    message:
      "Settle this account's pending reservations, active investments and maturity payouts before archiving it.",
  },
};

/** Opens, renames or archives one of the caller's own investment accounts. */
export async function saveInvestmentAccount(
  ctx: InvestorCtx,
  input: InvestmentAccountInput,
): Promise<CommandResult<{ accountId: string }>> {
  if (
    !input.accountId &&
    process.env.MULTIPLE_INVESTMENT_ACCOUNTS_ENABLED !== "true"
  )
    return fail(
      "additional_accounts_unavailable",
      "Opening additional accounts is not available yet.",
    );
  const operationId = ctx.newRequestId();
  const { data, error } = await ctx.db.rpc("manage_investment_account", {
    p_investor_id: ctx.userId,
    p_name: input.name,
    p_request_id: operationId,
    p_account_id: input.accountId || undefined,
    p_archive: input.archive,
  });
  if (error || !data) {
    const known =
      error?.message && Object.hasOwn(saveFailures, error.message)
        ? saveFailures[error.message]
        : undefined;
    console.error("investment_account.save_failed", {
      requestId: operationId,
      code:
        error?.code && /^[A-Z0-9]{5}$/.test(error.code)
          ? error.code
          : "UNKNOWN",
      recognized: Boolean(known || error?.code === "23505"),
    });
    if (error?.code === "23505")
      return fail(
        "account_name_taken",
        "You already have an active account with that name.",
      );
    if (known) return fail(known.code, known.message);
    return fail(
      "account_not_saved",
      `Could not save this account. Try again or contact support with reference ${operationId}.`,
      { reference: operationId },
    );
  }
  revalidatePath("/", "layout");
  return ok(input.archive ? "Account archived." : "Account saved.", {
    accountId: String(data),
  });
}

const moveFailures: Record<string, { code: string; message: string }> = {
  "partner unavailable": {
    code: "partner_unavailable",
    message: "Your partner access is unavailable. Refresh or contact support.",
  },
  "investment unavailable": {
    code: "investment_unavailable",
    message: "This investment is unavailable. Refresh and try again.",
  },
  "investment already moved": {
    code: "investment_already_moved",
    message:
      "This investment has already moved to another account. Refresh to see where it is now.",
  },
  "investment cannot be moved": {
    code: "investment_cannot_be_moved",
    message:
      "Only reserved and active investments can be moved. Matured and closed investments stay in their account.",
  },
  "investment already in account": {
    code: "investment_already_in_account",
    message: "This investment is already in that account.",
  },
  "investment account unavailable": {
    code: "account_unavailable",
    message:
      "That account is unavailable or has been archived. Refresh and choose an open account.",
  },
};

/**
 * Moves one of the caller's own investments to another of their open
 * accounts. The request id makes a repeat replay the original move instead
 * of applying it twice; the database function writes its audit row under it.
 */
export async function moveInvestmentAccount(
  ctx: InvestorCtx,
  input: MoveInvestmentInput,
): Promise<
  CommandResult<{
    investmentId: string;
    moveId: string | null;
    fromAccountId: string;
    toAccountId: string;
    replayed: boolean;
  }>
> {
  if (process.env.INVESTMENT_ACCOUNT_MOVES_ENABLED !== "true")
    return fail(
      "account_moves_unavailable",
      "Moving investments between accounts is not available yet.",
    );
  const { data, error } = await ctx.db.rpc("move_investment_account", {
    p_investor_id: ctx.userId,
    p_investment_id: input.investmentId,
    p_expected_account_id: input.fromAccountId,
    p_to_account_id: input.toAccountId,
    p_request_id: input.requestId,
  });
  if (error) {
    const known = Object.hasOwn(moveFailures, error.message)
      ? moveFailures[error.message]
      : undefined;
    console.error("investment_account.move_failed", {
      requestId: input.requestId,
      code: /^[A-Z0-9]{5}$/.test(error.code ?? "") ? error.code : "UNKNOWN",
      recognized: Boolean(known),
    });
    return known
      ? fail(known.code, known.message)
      : fail(
          "investment_not_moved",
          `Could not move this investment. Try again or contact support with reference ${input.requestId}.`,
          { reference: input.requestId },
        );
  }
  revalidatePath("/", "layout");
  const move = (data && typeof data === "object" && !Array.isArray(data)
    ? data
    : {}) as { move_id?: unknown; replayed?: unknown };
  return ok("Investment moved.", {
    investmentId: input.investmentId,
    moveId: typeof move.move_id === "string" ? move.move_id : null,
    fromAccountId: input.fromAccountId,
    toAccountId: input.toAccountId,
    replayed: move.replayed === true,
  });
}
