import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import { kampalaDateOfIso } from "@/lib/cycle-assignment";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";

// Reads behind Admin → Deposits, shared by the page and the MCP tools. Each
// takes the service-role client the caller already holds: the page after
// requireAdmin(), a tool from its administrator context.

type Reader = Pick<CommandDb, "from">;

const one = <T,>(value: T | T[] | null | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? null;

/** The partners a deposit can be allocated to: active partners, by name, the first 1,000. */
export function listDepositPartners(db: Reader) {
  return db
    .from("profiles")
    .select("id,legal_name,email,is_test")
    .eq("role", "investor")
    .eq("access_status", "active")
    .order("legal_name")
    .limit(1000);
}

/**
 * Posted deposits with their allocation lines, newest first. The caller adds
 * `.limit()` or `.range()`.
 */
export function recentBankDeposits(db: Reader) {
  return db
    .from("bank_deposits")
    .select(
      "id,bank_reference,received_amount_ugx,received_date,received_at,posted_at,authorization_method,authorized_on,evidence_reference,allocation_count,is_test,investor:profiles!bank_deposits_investor_id_fkey(legal_name),poster:profiles!bank_deposits_posted_by_fkey(legal_name),investment_cycles(name),bank_receipts(investment_id,received_amount_ugx,allocation_kind,deposit_line,investments(investment_accounts(name)))",
    )
    .order("posted_at", { ascending: false });
}

export type DepositReview = Awaited<ReturnType<typeof loadDepositReview>>;

/**
 * Everything "Review a deposit" shows for one partner and one Uganda payment
 * date: the cycle the date falls in, its agreement, the partner's accounts
 * and pending reservations, and how much room the partner and the cycle have.
 */
export async function loadDepositReview(
  db: Reader,
  partnerId: string,
  paidDate: string,
  today: string = kampalaDateOfIso(new Date().toISOString()),
) {
  const dayStart = new Date(`${paidDate}T00:00:00+03:00`).toISOString();
  const nextDay = new Date(
    Date.parse(`${paidDate}T00:00:00+03:00`) + 86_400_000,
  ).toISOString();
  // Same rule as the database: a cycle intersecting the Uganda payment day.
  const { data: cycles, error: cycleError } = await db
    .from("investment_cycles")
    .select(
      "id,name,status,opens_at,closes_at,maturity_date,capacity_ugx,projected_return_bps,agreement_versions(id,version,title,template_markdown,content_hash,is_legally_approved,published_at)",
    )
    .eq("record_origin", "portal")
    .lt("opens_at", nextDay)
    .gt("closes_at", dayStart)
    .limit(2);
  if (cycleError) throw new Error("Unable to load cycles");
  const cycle = cycles?.length === 1 ? cycles[0] : null;
  if (paidDate > today) return { status: "future" as const };
  if (!cycle)
    return cycles?.length
      ? { status: "several_cycles" as const }
      : { status: "no_cycle" as const };
  const agreement = one(cycle.agreement_versions);
  const [
    { data: accounts },
    { data: reservations },
    { data: partnerRows },
    { data: cycleRows },
    { data: profile },
  ] = await Promise.all([
    db
      .from("investment_accounts")
      .select("id,name,is_default")
      .eq("investor_id", partnerId)
      .is("archived_at", null)
      .order("is_default", { ascending: false })
      .order("name"),
    db
      .from("investments")
      .select("id,principal_ugx,requested_at,account_id,investment_accounts(name)")
      .eq("investor_id", partnerId)
      .eq("cycle_id", cycle.id)
      .eq("status", "reserved")
      .eq("record_origin", "portal")
      .order("requested_at"),
    db
      .from("investments")
      .select("principal_ugx")
      .eq("investor_id", partnerId)
      .eq("cycle_id", cycle.id)
      .in("status", ["reserved", "active"]),
    db
      .from("investments")
      .select("principal_ugx")
      .eq("cycle_id", cycle.id)
      .eq("is_test", false)
      .in("status", ["reserved", "active"]),
    db
      .from("profiles")
      .select("investment_limit_ugx,kyc_status")
      .eq("id", partnerId)
      .maybeSingle(),
  ]);
  const sum = (rows: { principal_ugx: number }[] | null) =>
    (rows ?? []).reduce((total, row) => total + Number(row.principal_ugx), 0);
  return {
    status: "ready" as const,
    cycle,
    closed: Date.parse(cycle.closes_at) <= Date.now(),
    // Null unless the cycle's agreement is legally approved and published:
    // without one nothing can be allocated.
    agreement:
      agreement?.is_legally_approved && agreement.published_at
        ? agreement
        : null,
    accounts: (accounts ?? []).map(({ id, name }) => ({ id, name })),
    reservations: (reservations ?? []).map((item) => ({
      id: item.id,
      accountId: item.account_id ?? "",
      accountName: one(item.investment_accounts)?.name ?? "Main Account",
      amount: String(item.principal_ugx),
      requestedAt: item.requested_at,
    })),
    partnerLimitUgx: effectiveInvestmentLimit(profile?.investment_limit_ugx),
    partnerInCycleUgx: sum(partnerRows),
    cycleUsedUgx: sum(cycleRows),
  };
}
