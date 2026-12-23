import "server-only";

import { cycleActualReturnUgx } from "@/lib/actual-returns";
import type { CommandDb } from "@/lib/commands/context";

// Reads behind Admin → Maturities → Offline reinvestment, shared by the page
// and the MCP tools. Each takes the service-role client the caller already
// holds: the page after requireAdmin(), a tool from its administrator context.

type Reader = Pick<CommandDb, "from">;

/** The most unclaimed matured investments the page offers to choose from. */
export const OFFLINE_CANDIDATE_LIMIT = 250;

/** Recorded authorizations, newest first, rows `first` to `last` inclusive. */
export function listOfflineAuthorizations(
  db: Reader,
  first: number,
  last: number,
) {
  return db
    .from("offline_reinvestment_authorizations")
    .select(
      "id,status,amount_ugx,authorized_on,method,target_maturity_date,target_return_bps,evidence_reference,verification_notes,fulfilled_investment_id,revocation_reason,legacy_partner_identities(canonical_name),investment_cycles(name),agreement_versions(version),profiles!offline_reinvestment_authorizations_recorded_by_fkey(legal_name)",
    )
    .order("recorded_at", { ascending: false })
    .range(first, last);
}

/** Matured investments of partners with no login that were not reported paid. */
export function listOfflineCandidates(db: Reader) {
  return db
    .from("investments")
    .select(
      "id,principal_ugx,maturity_date,legacy_partner_identities(canonical_name),investment_cycles(name,actual_return_bps)",
    )
    .eq("status", "matured")
    .is("investor_id", null)
    .neq("payout_basis", "reported_paid")
    .is("administratively_archived_at", null)
    .order("maturity_date")
    .limit(OFFLINE_CANDIDATE_LIMIT);
}

/** Open portal cycles, each with its agreement: where a reinvestment can go. */
export function listOpenPortalCycles(db: Reader) {
  return db
    .from("investment_cycles")
    .select(
      "id,name,opens_at,closes_at,maturity_date,projected_return_bps,agreement_versions(id,version,title,template_markdown,content_hash,is_legally_approved,published_at)",
    )
    .eq("status", "open")
    .eq("record_origin", "portal");
}

type Candidate = NonNullable<
  Awaited<ReturnType<typeof listOfflineCandidates>>["data"]
>[number];
type OpenCycle = NonNullable<
  Awaited<ReturnType<typeof listOpenPortalCycles>>["data"]
>[number];

/**
 * What the page works out for the chosen investment: the full reinvestment
 * amount (principal plus the source cycle's recorded actual return), the
 * destination cycle and whether an authorization can be recorded now.
 */
export function offlineReinvestmentTerms(
  selected: Candidate | undefined,
  cycles: OpenCycle[] | null | undefined,
  now: number = Date.now(),
) {
  const cycle = cycles?.[0];
  const agreement = cycle?.agreement_versions;
  const sourceCycle = selected?.investment_cycles;
  const amount =
    selected && sourceCycle?.actual_return_bps != null
      ? (
          Number(selected.principal_ugx) +
          cycleActualReturnUgx(
            selected.principal_ugx,
            sourceCycle.actual_return_bps,
          )
        ).toFixed(2)
      : null;
  const enrollmentOpen =
    cycle &&
    now >= Date.parse(cycle.opens_at) &&
    now < Date.parse(cycle.closes_at);
  return { cycle, agreement, amount, enrollmentOpen };
}
