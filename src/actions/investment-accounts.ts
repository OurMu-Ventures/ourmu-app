"use server";

import { redirect } from "next/navigation";
import { requireInvestor } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import {
  investmentAccountInput,
  moveInvestmentAccount as moveInvestmentAccountCommand,
  moveInvestmentInput,
  saveInvestmentAccount as saveInvestmentAccountCommand,
} from "@/lib/commands/investment-accounts";
import { toActionState } from "@/lib/commands/result";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ActionState } from "@/lib/validation";

export async function saveInvestmentAccount(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const parsed = investmentAccountInput.safeParse({
    accountId: formData.get("accountId") ?? "",
    name: formData.get("name"),
    archive: formData.get("archive") === "true",
  });
  if (!parsed.success)
    return { ok: false, message: "Enter an account name of 1–80 characters." };
  const result = await saveInvestmentAccountCommand(
    webContext.investor(profile, { createAdminClient, requestId }),
    parsed.data,
  );
  if (!result.ok) return toActionState(result);
  redirect(`/accounts?account=${result.data.accountId}`);
}

export async function moveInvestmentAccount(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  if (process.env.INVESTMENT_ACCOUNT_MOVES_ENABLED !== "true")
    return {
      ok: false,
      message: "Moving investments between accounts is not available yet.",
    };
  const parsed = moveInvestmentInput.safeParse({
    investmentId: formData.get("investmentId"),
    fromAccountId: formData.get("fromAccountId"),
    toAccountId: formData.get("toAccountId"),
    requestId: formData.get("requestId"),
  });
  if (!parsed.success)
    return { ok: false, message: "Choose the account to move this investment to." };
  // The browser's request ID makes a double submit or retry replay the
  // original move instead of applying it twice.
  const result = await moveInvestmentAccountCommand(
    webContext.investor(profile, { createAdminClient }),
    parsed.data,
  );
  if (!result.ok) return toActionState(result);
  redirect(`/investments/${parsed.data.investmentId}?moved=1`);
}
