import "server-only";

import { investmentReturnView } from "@/lib/actual-returns";
import type { CommandDb } from "@/lib/commands/context";
import {
  canChooseMaturity,
  investmentCycleTitle,
  investmentRecordedDate,
  investmentTitle,
  pendingReinvestmentCycle,
  pendingReinvestmentDue,
  reinvestmentLinks,
} from "@/lib/investments";
import { investmentStatusLabel } from "@/lib/partner-portfolio";

// Reads behind the partner's dashboard, investment list, investment record and
// new-investment pages, shared by those pages and the MCP tools. The owner
// filter is explicit on every query: pages pass the cookie session client
// (row-level security is then a second line), tools pass the service-role
// client, where these filters are the only line.

type Reader = Pick<CommandDb, "from">;

// ---------------------------------------------------------------------------
// What row-level security adds for a signed-in partner, restated for callers
// that read with the service role.
// ---------------------------------------------------------------------------

const ALWAYS_VISIBLE_ORIGINS = ["portal", "hybrid"];

/**
 * The rule of the `investments_self_read` policy beyond ownership: a partner
 * sees a portal or hybrid record, and an imported one only once its import
 * batch was accepted. Pages get this from row-level security; a service-role
 * caller must apply it. Reads `import_batches` only when a row needs it.
 */
export async function onlyRecordsVisibleToPartner<
  T extends { record_origin: string; import_batch_id: string | null },
>(db: Reader, rows: T[]): Promise<T[]> {
  const batchIds = [
    ...new Set(
      rows
        .filter((row) => !ALWAYS_VISIBLE_ORIGINS.includes(row.record_origin))
        .map((row) => row.import_batch_id)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  let accepted = new Set<string>();
  if (batchIds.length) {
    const { data } = await db
      .from("import_batches")
      .select("id")
      .in("id", batchIds)
      .eq("status", "accepted");
    accepted = new Set((data ?? []).map((batch) => batch.id));
  }
  return rows.filter(
    (row) =>
      ALWAYS_VISIBLE_ORIGINS.includes(row.record_origin) ||
      (row.import_batch_id !== null && accepted.has(row.import_batch_id)),
  );
}

/**
 * Cycles, agreement texts and the receiving bank details are shown only to an
 * active, KYC-verified partner (the `cycles_approved_investor_read`,
 * `agreements_approved_investor_read` and `bank_instructions_approved_read`
 * policies). A service-role caller asks this first.
 */
export function seesCurrentOfferings(profile: {
  access_status: string;
  kyc_status: string;
}) {
  return profile.access_status === "active" && profile.kyc_status === "verified";
}

// ---------------------------------------------------------------------------
// Dashboard and investment list
// ---------------------------------------------------------------------------

/**
 * The partner's placements in the given accounts, newest first, without
 * cancelled reservations (no partner page lists those). Null when the rows
 * could not be read.
 */
export async function listPartnerInvestments(
  db: Reader,
  investorId: string,
  accountIds: string[],
) {
  const { data } = await db
    .from("investments")
    .select(
      "id,account_id,alias,status,record_origin,import_batch_id,principal_ugx,projected_return_ugx,projected_value_ugx,maturity_date,requested_at,payout_basis,reported_return_ugx,reported_payout_ugx,offline_settlement_id,investment_cycles(name,opens_at,actual_return_bps,legacy_settlement),investment_receipts!investment_receipts_investment_id_fkey(source,transaction_date,original:investments!investment_receipts_original_investment_id_fkey(id,investment_cycles(name))),reinvestment_receipts:investment_receipts!investment_receipts_original_investment_id_fkey(created:investments!investment_receipts_investment_id_fkey(id,investment_cycles(name))),maturity_instructions!maturity_instructions_investment_id_fkey(status,choice,investment_cycles!maturity_instructions_target_cycle_id_fkey(name,maturity_date,closes_at))",
    )
    .eq("investor_id", investorId)
    .in("account_id", accountIds)
    .neq("status", "cancelled")
    .order("requested_at", { ascending: false });
  return data ?? null;
}

export type PartnerInvestmentRow = NonNullable<
  Awaited<ReturnType<typeof listPartnerInvestments>>
>[number];

/**
 * What a placement card shows, worked out once for the dashboard, the
 * investment list and the list tool.
 */
export function placementCardView(
  item: PartnerInvestmentRow,
  accounts: { id: string; name: string }[],
  nowMs = Date.now(),
) {
  const cycle = Array.isArray(item.investment_cycles)
    ? item.investment_cycles[0]
    : item.investment_cycles;
  const paid = item.payout_basis === "reported_paid";
  const maturityAction = canChooseMaturity(
    item,
    item.maturity_instructions?.status,
  );
  const returns = investmentReturnView(item, cycle);
  const defaultTitle = investmentCycleTitle(cycle?.name);
  const pendingReinvestment = pendingReinvestmentCycle(
    item.maturity_instructions,
    item.maturity_instructions?.investment_cycles,
  );
  return {
    investmentId: item.id,
    accountName: accounts.find((account) => account.id === item.account_id)
      ?.name,
    alias: item.alias,
    defaultTitle,
    name: investmentTitle(item.alias, defaultTitle),
    status: item.status,
    statusLabel: paid ? "Reported paid" : investmentStatusLabel(item.status),
    principalUgx: item.principal_ugx,
    isPaid: paid,
    returnBasis: returns.basis,
    returnPending: returns.pending,
    returnRevisable: returns.revisable,
    profitUgx: returns.valueUgx - Number(item.principal_ugx),
    payoutUgx: returns.valueUgx,
    maturityDate: item.maturity_date,
    startIso: item.requested_at,
    recordedDate: investmentRecordedDate(
      item.investment_receipts,
      item.status,
      item.requested_at,
    ),
    ...reinvestmentLinks(item),
    pendingReinvestment,
    pendingReinvestmentDue: pendingReinvestmentDue(pendingReinvestment, nowMs),
    detailAction: maturityAction,
  };
}

/** The dashboard's figures over the listed placements. */
export function portfolioTotals(investments: PartnerInvestmentRow[]) {
  const activeInvestments = investments.filter((item) =>
    ["reserved", "active"].includes(item.status),
  );
  const maturedInvestments = investments.filter(
    (item) => item.status === "matured",
  );
  const principal = activeInvestments.reduce(
    (sum, item) => sum + Number(item.principal_ugx),
    0,
  );
  const activeReturns = activeInvestments.map((item) =>
    investmentReturnView(item, item.investment_cycles),
  );
  const projected = activeReturns.reduce((sum, view) => sum + view.valueUgx, 0);
  const actualCount = activeReturns.filter(
    (view) => view.basis === "actual",
  ).length;
  return {
    principal,
    projected,
    activeCount: activeInvestments.length,
    actualCount,
    maturedCount: maturedInvestments.length,
  };
}

/** The cycle open for investment now, as the dashboard shows it, or null. */
export async function getOpenCycle(db: Reader, nowIso: string) {
  const { data } = await db
    .from("investment_cycles")
    .select("id,name,projected_return_bps,maturity_date,closes_at")
    .eq("status", "open")
    .lte("opens_at", nowIso)
    .gt("closes_at", nowIso)
    .maybeSingle();
  return data ?? null;
}

/** Whether the person has recorded a next of kin (needed before investing). */
export async function hasNextOfKin(db: Reader, userId: string) {
  const { data } = await db
    .from("next_of_kin")
    .select("id")
    .eq("user_id", userId)
    .maybeSingle();
  return Boolean(data);
}

// ---------------------------------------------------------------------------
// New investment
// ---------------------------------------------------------------------------

/** The open cycle with the agreement version a reservation would accept. */
export async function getOpenCycleWithAgreement(db: Reader, nowIso: string) {
  const { data } = await db
    .from("investment_cycles")
    .select(
      "id,name,projected_return_bps,maturity_date,closes_at,agreement_versions(id,title,version,content_hash)",
    )
    .eq("status", "open")
    .lte("opens_at", nowIso)
    .gt("closes_at", nowIso)
    .maybeSingle();
  return data ?? null;
}

/** The receiving bank details the new-investment page shows, or null. */
export async function getReceivingBank(db: Reader) {
  const { data } = await db
    .from("bank_instructions")
    .select("bank_name,account_name,account_number,branch,instructions")
    .eq("is_active", true)
    .maybeSingle();
  return data ?? null;
}

// ---------------------------------------------------------------------------
// One investment record
// ---------------------------------------------------------------------------

/** One of the partner's own investments with what its record page shows. */
export async function getPartnerInvestment(
  db: Reader,
  investorId: string,
  investmentId: string,
) {
  const { data } = await db
    .from("investments")
    .select(
      "id,account_id,alias,status,record_origin,import_batch_id,principal_ugx,projected_return_bps,projected_return_ugx,projected_value_ugx,maturity_date,requested_at,payout_basis,reported_return_ugx,reported_payout_ugx,offline_settlement_id,investment_agreements(id,pdf_status),bank_receipts!bank_receipts_investment_id_fkey(allocation_kind),investment_receipts!investment_receipts_investment_id_fkey(id,receipt_number,pdf_status,source,transaction_date,original:investments!investment_receipts_original_investment_id_fkey(id,investment_cycles(name))),reinvestment_receipts:investment_receipts!investment_receipts_original_investment_id_fkey(created:investments!investment_receipts_investment_id_fkey(id,investment_cycles(name))),investment_cycles(name,opens_at,closes_at,actual_return_bps,legacy_settlement)",
    )
    .eq("id", investmentId)
    .eq("investor_id", investorId)
    .maybeSingle();
  return data ?? null;
}

/** The moves of one of the partner's investments between accounts, oldest first. */
export async function listInvestmentAccountMoves(
  db: Reader,
  investorId: string,
  investmentId: string,
) {
  const { data } = await db
    .from("investment_account_moves")
    .select("id,from_account_id,to_account_id,moved_at")
    .eq("investment_id", investmentId)
    .eq("investor_id", investorId)
    .order("moved_at");
  return data ?? null;
}

/** The partner's maturity choice for one of their investments, or null. */
export async function getMaturityInstruction(
  db: Reader,
  investorId: string,
  investmentId: string,
) {
  const { data } = await db
    .from("maturity_instructions")
    .select(
      "id,status,choice,amount_basis,needs_resolution,requested_withdrawal_ugx,projected_payout_ugx,projected_reinvest_ugx,resolution_notes,proposed_actual_roi_ugx,confirmed_actual_roi_ugx,actual_payout_ugx,actual_reinvest_ugx,actual_roi_ugx,target_cycle_id",
    )
    .eq("investment_id", investmentId)
    .eq("investor_id", investorId)
    .maybeSingle();
  return data ?? null;
}

/** The partner's saved payout destinations, newest first, masked as the page shows them. */
export async function listActivePayoutDestinations(
  db: Reader,
  investorId: string,
) {
  const { data } = await db
    .from("payout_destinations")
    .select("id,channel,provider_label,account_name,account_last_four")
    .eq("investor_id", investorId)
    .eq("is_active", true)
    .order("created_at", { ascending: false });
  return data ?? null;
}

/** The portal cycle a reinvestment would go into now, with its agreement title. */
export async function getOpenPortalCycle(db: Reader, nowIso: string) {
  const { data } = await db
    .from("investment_cycles")
    .select(
      "id,name,maturity_date,agreement_version_id,agreement_versions(title)",
    )
    .eq("status", "open")
    .eq("record_origin", "portal")
    .lte("opens_at", nowIso)
    .gt("closes_at", nowIso)
    .maybeSingle();
  return data ?? null;
}

/** The name and maturity date of one cycle (a recorded reinvestment target). */
export async function getCycleSummary(db: Reader, cycleId: string) {
  const { data } = await db
    .from("investment_cycles")
    .select("id,name,maturity_date,closes_at")
    .eq("id", cycleId)
    .maybeSingle();
  return data ?? null;
}
