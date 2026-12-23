import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import { partnerInvestmentFilter, type PortfolioPartner } from "@/lib/partners";

// Reads behind Admin → Investments, shared by the page and the MCP tools. Each
// takes the service-role client the caller already holds: the page after
// requireAdmin(), a tool from its administrator context.

type Reader = Pick<CommandDb, "from">;

/** Every cycle, newest first: the register's cycle filter. */
export function listRegisterCycles(db: Reader) {
  return db
    .from("investment_cycles")
    .select("id,name")
    .order("opens_at", { ascending: false });
}

/**
 * The investment register, newest first, rows `first` to `last` inclusive,
 * with the exact total. `partner` must be a resolved partner (its ids come
 * from database rows, never from raw input).
 */
export function listRegisterInvestments(
  db: Reader,
  filters: { partner: PortfolioPartner | null; cycleId: string },
  first: number,
  last: number,
) {
  let query = db
    .from("investments")
    .select(
      "id,investor_id,legacy_partner_id,cycle_id,record_origin,status,units,principal_ugx,projected_value_ugx,reported_payout_ugx,requested_at,maturity_date,investment_accounts(name),profiles(legal_name,email),investment_cycles(name),legacy_partner_identities(canonical_name,normalized_email,profile_id),investment_receipts!investment_receipts_investment_id_fkey(id,receipt_number,pdf_status)",
      { count: "exact" },
    );
  if (filters.partner)
    query = query.or(partnerInvestmentFilter(filters.partner));
  if (filters.cycleId) query = query.eq("cycle_id", filters.cycleId);
  return query
    .order("requested_at", { ascending: false })
    .order("id", { ascending: false })
    .range(first, last);
}
