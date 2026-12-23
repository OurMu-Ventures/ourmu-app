import "server-only";

import { cache } from "react";
import { notFound } from "next/navigation";
import { listInvestmentAccounts } from "@/lib/queries/investment-accounts";
import { createClient } from "@/lib/supabase/server";

export const getInvestmentAccounts = cache(async (investorId: string) => {
  const client = await createClient();
  const data = await listInvestmentAccounts(client, investorId);
  if (!data) throw new Error("Could not load investment accounts.");
  return data;
});

export async function resolveInvestmentAccount(
  investorId: string,
  requested?: string,
) {
  const accounts = await getInvestmentAccounts(investorId);
  const selected =
    !requested || requested === "all"
      ? null
      : accounts.find((account) => account.id === requested);
  if (selected === undefined) notFound();
  return { accounts, selected };
}

export { accountHref } from "@/lib/investment-account-context";
