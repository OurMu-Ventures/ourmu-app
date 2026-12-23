import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { CommandDb } from "@/lib/commands/context";
import type { DepositSlip } from "@/lib/deposit-slips";

// Reads behind Admin → Activations, shared by the page and the MCP tools. Each
// takes the service-role client the caller already holds: the page after
// requireAdmin(), a tool from its administrator context.

type Reader = Pick<CommandDb, "from">;

/** One portal investment that is active now, for the "activated" banner. */
export function getActivatedInvestment(db: Reader, investmentId: string) {
  return db
    .from("investments")
    .select(
      "id,principal_ugx,activated_at,investment_accounts(name),profiles(legal_name),investment_cycles(name)",
    )
    .eq("id", investmentId)
    .eq("status", "active")
    .eq("record_origin", "portal")
    .maybeSingle();
}

/**
 * Portal reservations awaiting activation, oldest first, rows `first` to
 * `last` inclusive, with the exact total.
 */
export function listPendingActivations(db: Reader, first: number, last: number) {
  return db
    .from("investments")
    .select(
      "id,status,principal_ugx,requested_at,maturity_date,is_test,policy_version,investment_accounts(name),profiles(legal_name,email),investment_cycles(name)",
      { count: "exact" },
    )
    .eq("status", "reserved")
    .eq("record_origin", "portal")
    .eq("payout_basis", "projected")
    .order("requested_at", { ascending: true })
    .order("id", { ascending: true })
    .range(first, last);
}

/**
 * The deposit slips partners uploaded for these reservations that can still
 * be viewed, oldest first, grouped by investment. `db` is the untyped client
 * of "@/lib/deposit-slips" (the table is not in the generated types).
 */
export async function readySlipsByInvestment(
  db: Pick<SupabaseClient, "from">,
  investmentIds: string[],
) {
  const slipsByInvestment = new Map<string, DepositSlip[]>();
  if (!investmentIds.length) return slipsByInvestment;
  const { data: slips } = await db
    .from("deposit_slips")
    .select(
      "id,investment_id,investor_id,path,mime,bytes,state,created_at,expires_at",
    )
    .in("investment_id", investmentIds)
    .eq("state", "ready")
    .gt("expires_at", new Date().toISOString())
    .order("created_at");
  for (const slip of (slips ?? []) as DepositSlip[]) {
    const group = slipsByInvestment.get(slip.investment_id) ?? [];
    group.push(slip);
    slipsByInvestment.set(slip.investment_id, group);
  }
  return slipsByInvestment;
}
