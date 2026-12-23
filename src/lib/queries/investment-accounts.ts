import "server-only";

import type { CommandDb } from "@/lib/commands/context";

// Reads of a partner's investment accounts, shared by the pages and the MCP
// tools. The owner filter is explicit on every query: pages pass the cookie
// session client (row-level security is then a second line), tools pass the
// service-role client, where this filter is the only line.

type Reader = Pick<CommandDb, "from">;

/** The investor's own accounts, oldest first; null when they cannot be read. */
export async function listInvestmentAccounts(db: Reader, investorId: string) {
  const { data, error } = await db
    .from("investment_accounts")
    .select("id,name,is_default,archived_at")
    .eq("investor_id", investorId)
    .order("created_at");
  if (error || !data) return null;
  return data;
}
