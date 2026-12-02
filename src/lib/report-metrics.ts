import { maturityChoiceLabel } from "@/lib/maturity";
import { dateBounds, kampalaDay, recentMonths } from "@/lib/report-period";

// Rows as the report queries return them. Everything below is pure, so the
// figures can be tested without a database.
export type ReportRows = {
  investments: {
    id: string;
    cycle_id: string;
    investor_id: string | null;
    legacy_partner_id: string | null;
    principal_ugx: number;
    activated_at: string | null;
    requested_at: string;
    matured_at: string | null;
    maturity_date: string;
    status: string;
    record_origin: string;
    investment_cycles: { name: string } | null;
    import_batches: { status: string } | null;
  }[];
  identities: {
    id: string;
    profile_id: string | null;
    canonical_name: string;
    import_batches: { status: string } | null;
  }[];
  profiles: {
    id: string;
    legal_name: string;
    created_at: string;
    updated_at: string;
    access_status: string;
    import_batch_id: string | null;
    import_batches: { status: string } | null;
  }[];
  // Resolved closure requests: when each closed account was closed.
  closures: { id: string; user_id: string; resolved_at: string | null }[];
  receipts: {
    id: string;
    investment_id: string;
    bank_reference: string;
    received_amount_ugx: number;
    received_date: string;
  }[];
  settlements: {
    id: string;
    investor_id: string;
    choice: string;
    actual_payout_ugx: number | null;
    actual_reinvest_ugx: number | null;
    fulfilled_at: string | null;
  }[];
  offline: {
    id: string;
    legacy_partner_id: string;
    amount_ugx: number;
    fulfilled_at: string | null;
  }[];
  applications: {
    id: string;
    legal_name: string;
    status: string;
    created_at: string;
  }[];
};

type Source = "bank" | "reinvested" | "imported";
type Placement = {
  id: string;
  // "profile/<id>" or "legacy/<id>": also the partner's admin page path.
  owner: string | null;
  cycleId: string;
  cycle: string;
  principal: number;
  start: number;
  end: number;
  maturityDate: string;
  source: Source;
};

export type ReportData = ReturnType<typeof buildReportData>;

const OFFLINE = "offline";

export function buildReportData(rows: ReportRows) {
  const linked = new Map(
    rows.identities.flatMap((identity) =>
      identity.profile_id ? [[identity.id, identity.profile_id]] : [],
    ),
  );
  // A placement belongs to a portal profile, or to an imported partner who
  // has no portal account yet. Linked imported partners resolve to their
  // profile so each partner is counted once.
  const ownerOf = (investorId: string | null, legacyId: string | null) =>
    investorId
      ? `profile/${investorId}`
      : legacyId
        ? linked.has(legacyId)
          ? `profile/${linked.get(legacyId)}`
          : `legacy/${legacyId}`
        : null;
  const bankFunded = new Set(rows.receipts.map((row) => row.investment_id));

  const placements: Placement[] = [];
  for (const row of rows.investments) {
    const imported = row.record_origin === "legacy_import";
    if (imported && row.import_batches?.status !== "accepted") continue;
    // Imported records carry no activation time; their recorded start date
    // stands in, as it does on their investment receipts.
    const started = row.activated_at ?? (imported ? row.requested_at : null);
    if (!started) continue;
    const matured =
      row.matured_at ??
      (row.status === "matured" ? row.maturity_date + "T00:00:00+03:00" : null);
    placements.push({
      id: row.id,
      owner: ownerOf(row.investor_id, row.legacy_partner_id),
      cycleId: row.cycle_id,
      cycle: row.investment_cycles?.name ?? "Unnamed cycle",
      principal: row.principal_ugx,
      start: Date.parse(started),
      end: matured ? Date.parse(matured) : Infinity,
      maturityDate: row.maturity_date,
      source: imported
        ? "imported"
        : bankFunded.has(row.id)
          ? "bank"
          : "reinvested",
    });
  }

  // Partners from an import that is staged or failed are not partners yet.
  const accepted = (batch: { status: string } | null) =>
    batch?.status === "accepted";
  const closedAt = new Map<string, number>();
  for (const row of rows.closures)
    if (row.resolved_at)
      closedAt.set(
        row.user_id,
        Math.max(closedAt.get(row.user_id) ?? 0, Date.parse(row.resolved_at)),
      );
  const partners = new Map<
    string,
    { name: string; created: number | null; closedAt: number | null }
  >();
  for (const identity of rows.identities)
    if (!identity.profile_id && accepted(identity.import_batches))
      partners.set(`legacy/${identity.id}`, {
        name: identity.canonical_name,
        created: null,
        closedAt: null,
      });
  for (const profile of rows.profiles) {
    if (profile.import_batch_id && !accepted(profile.import_batches)) continue;
    partners.set(`profile/${profile.id}`, {
      name: profile.legal_name,
      created: Date.parse(profile.created_at),
      // An account closed without a resolved closure request takes its last
      // change as the closing time.
      closedAt:
        profile.access_status === "closed"
          ? (closedAt.get(profile.id) ?? Date.parse(profile.updated_at))
          : null,
    });
  }

  const firstStart = new Map<string, number>();
  for (const placement of placements)
    if (placement.owner)
      firstStart.set(
        placement.owner,
        Math.min(firstStart.get(placement.owner) ?? Infinity, placement.start),
      );

  const settlements = [
    ...rows.settlements.map((row) => ({
      id: row.id,
      owner: ownerOf(row.investor_id, null),
      kind: row.choice,
      payout: row.actual_payout_ugx ?? 0,
      reinvest: row.actual_reinvest_ugx ?? 0,
      at: row.fulfilled_at,
    })),
    ...rows.offline.map((row) => ({
      id: row.id,
      owner: ownerOf(null, row.legacy_partner_id),
      kind: OFFLINE,
      payout: 0,
      reinvest: row.amount_ugx,
      at: row.fulfilled_at,
    })),
  ].flatMap((row) => (row.at ? [{ ...row, at: Date.parse(row.at) }] : []));

  const receipts = rows.receipts.map((row) => ({
    id: row.id,
    investmentId: row.investment_id,
    reference: row.bank_reference,
    amount: row.received_amount_ugx,
    day: row.received_date,
  }));

  const cashDays = [
    ...receipts.map((row) => row.day),
    ...settlements.map((row) => kampalaDay(row.at)),
  ].sort();

  return {
    placements,
    placementById: new Map(placements.map((item) => [item.id, item])),
    partners,
    firstStart,
    settlements,
    receipts,
    applications: rows.applications.map((row) => ({
      id: row.id,
      name: row.legal_name,
      status: row.status,
      at: Date.parse(row.created_at),
    })),
    // The first day with any recorded cash movement, if there is one.
    cashRecordsFrom: cashDays[0] ?? null,
  };
}

export function partnerName(data: ReportData, owner: string | null) {
  return (owner && data.partners.get(owner)?.name) || "Unknown partner";
}

const CHOICE_MEANINGS: Record<string, string> = {
  withdraw_all: "withdraw everything",
  withdraw_roi_reinvest_principal: "withdraw part, reinvest the rest",
  reinvest_all: "reinvest everything",
};

function settlementLabel(kind: string) {
  if (kind === OFFLINE) return "Offline reinvestment";
  const meaning = CHOICE_MEANINGS[kind];
  return maturityChoiceLabel(kind) + (meaning ? ` (${meaning})` : "");
}

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function median(values: number[]) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

// Active principal per partner at an instant, largest first.
function holdings(data: ReportData, at: number) {
  const byOwner = new Map<string, { principal: number; count: number }>();
  for (const item of data.placements) {
    if (!item.owner || item.start >= at || item.end < at) continue;
    const held = byOwner.get(item.owner) ?? { principal: 0, count: 0 };
    held.principal += item.principal;
    held.count++;
    byOwner.set(item.owner, held);
  }
  return [...byOwner.entries()]
    .map(([owner, held]) => ({ owner, ...held }))
    .sort((a, b) => b.principal - a.principal);
}

// Everyone who counted as a partner by an instant: partners who had placed
// by then and portal investor profiles that existed by then. Accounts closed
// by then leave the count unless they still held an active placement.
function knownPartners(data: ReportData, at: number, active: Set<string>) {
  const known = new Set(active);
  const open = (owner: string) => {
    const closed = data.partners.get(owner)?.closedAt ?? null;
    return closed === null || closed >= at;
  };
  for (const [owner, first] of data.firstStart)
    if (first < at && open(owner)) known.add(owner);
  for (const [owner, partner] of data.partners)
    if (partner.created !== null && partner.created < at && open(owner))
      known.add(owner);
  return known;
}

export type PeriodMetrics = ReturnType<typeof periodMetrics>;

export function periodMetrics(data: ReportData, from: string, to: string) {
  const bounds = dateBounds(from, to);
  const start = Date.parse(bounds.start);
  const end = Date.parse(bounds.end);
  const within = (time: number) => time >= start && time < end;

  const activated = data.placements.filter((item) => within(item.start));
  const cycles = new Map<
    string,
    { id: string; name: string; count: number; principal: number }
  >();
  const origin = { firstTime: 0, existing: 0, reinvested: 0 };
  for (const item of activated) {
    const cycle = cycles.get(item.cycleId) ?? {
      id: item.cycleId,
      name: item.cycle,
      count: 0,
      principal: 0,
    };
    cycle.count++;
    cycle.principal += item.principal;
    cycles.set(item.cycleId, cycle);
    origin[placementOrigin(data, item, start)] += item.principal;
  }

  const received = data.receipts.filter(
    (row) => row.day >= from && row.day <= to,
  );
  // Cash is dated by the bank; activation by when it was posted. These two
  // amounts explain any gap between them.
  let receivedActivatedElsewhere = 0;
  let activatedReceivedElsewhere = 0;
  for (const row of data.receipts) {
    const placement = data.placementById.get(row.investmentId);
    if (!placement) continue;
    const receivedHere = row.day >= from && row.day <= to;
    if (receivedHere && !within(placement.start))
      receivedActivatedElsewhere += row.amount;
    if (!receivedHere && within(placement.start))
      activatedReceivedElsewhere += row.amount;
  }

  const settled = data.settlements.filter((row) => within(row.at));
  const choices = new Map<
    string,
    {
      kind: string;
      label: string;
      count: number;
      payout: number;
      reinvest: number;
    }
  >();
  for (const row of settled) {
    const choice = choices.get(row.kind) ?? {
      kind: row.kind,
      label: settlementLabel(row.kind),
      count: 0,
      payout: 0,
      reinvest: 0,
    };
    choice.count++;
    choice.payout += row.payout;
    choice.reinvest += row.reinvest;
    choices.set(row.kind, choice);
  }
  const withdrawn = sum(settled.map((row) => row.payout));
  const reinvested = sum(settled.map((row) => row.reinvest));

  const held = holdings(data, end);
  const activeOwners = new Set(held.map((item) => item.owner));
  const activePrincipal = sum(held.map((item) => item.principal));
  const top = held.slice(0, 5);

  return {
    principal: sum(activated.map((item) => item.principal)),
    count: activated.length,
    medianPlacement: median(activated.map((item) => item.principal)),
    importedPrincipal: sum(
      activated
        .filter((item) => item.source === "imported")
        .map((item) => item.principal),
    ),
    origin,
    cycles: [...cycles.values()].sort((a, b) => b.principal - a.principal),
    applications: data.applications.filter((row) => within(row.at)).length,
    newCash: sum(received.map((row) => row.amount)),
    receivedActivatedElsewhere,
    activatedReceivedElsewhere,
    withdrawn,
    reinvested,
    // Share of settled maturity value that stayed invested.
    retention:
      withdrawn + reinvested ? reinvested / (withdrawn + reinvested) : null,
    choices: [...choices.values()].sort(
      (a, b) => b.payout + b.reinvest - (a.payout + a.reinvest),
    ),
    newPartners: [...data.firstStart.values()].filter(within).length,
    activePartners: activeOwners.size,
    inactivePartners:
      knownPartners(data, end, activeOwners).size - activeOwners.size,
    activeInvestments: data.placements.filter(
      (item) => item.start < end && item.end > start,
    ).length,
    activePrincipal,
    topPartners: top.map((item) => ({
      owner: item.owner,
      name: partnerName(data, item.owner),
      principal: item.principal,
      share: activePrincipal ? item.principal / activePrincipal : 0,
    })),
    topShare: activePrincipal
      ? sum(top.map((item) => item.principal)) / activePrincipal
      : null,
  };
}

// Reinvested maturity proceeds, a partner's first money, or more money from
// a partner who had already placed before the period.
function placementOrigin(
  data: ReportData,
  item: Placement,
  periodStart: number,
) {
  if (item.source === "reinvested") return "reinvested" as const;
  const first = item.owner ? data.firstStart.get(item.owner) : undefined;
  return first !== undefined && first < periodStart
    ? ("existing" as const)
    : ("firstTime" as const);
}

// Relative change between two figures, or null when there is no base.
export function change(current: number, previous: number) {
  return previous ? (current - previous) / Math.abs(previous) : null;
}

// One row per recent calendar month, each with its change on the month
// before. The current month is incomplete, so it carries no change.
export function monthlyTrend(data: ReportData, months: number, today?: string) {
  const figures = recentMonths(months + 1, today).map((month) => ({
    ...month,
    metrics: periodMetrics(data, month.from, month.to),
  }));
  return figures.slice(1).map((month, i) => ({
    ...month,
    previous: month.partial ? null : figures[i].metrics,
  }));
}

export const TREND_COLUMNS = [
  { key: "principal", label: "Principal activated", kind: "ugx" },
  { key: "newCash", label: "New cash invested", kind: "ugx" },
  { key: "withdrawn", label: "Cash withdrawn", kind: "ugx" },
  { key: "reinvested", label: "Cash reinvested", kind: "ugx" },
  { key: "newPartners", label: "New partners", kind: "number" },
  { key: "activePartners", label: "Active partners", kind: "number" },
] as const;

export const REPORT_VIEWS = {
  activations: "Placements activated",
  "cash-received": "New cash received",
  settlements: "Maturity settlements",
  "new-partners": "New partners",
  partners: "Partners at period end",
  "active-investments": "Investments active during the period",
  applications: "Applications received",
  trend: "Monthly trend",
} as const;
export type ReportView = keyof typeof REPORT_VIEWS;

// The dates a view's records cover. The trend always covers the last 12
// months, whatever period is selected.
export function viewRange(
  view: ReportView,
  period: { from: string; to: string; today: string },
) {
  if (view !== "trend") return { from: period.from, to: period.to };
  return { from: recentMonths(12, period.today)[0].from, to: period.today };
}

export function isReportView(value: unknown): value is ReportView {
  return typeof value === "string" && Object.hasOwn(REPORT_VIEWS, value);
}

type Kind = "text" | "day" | "ugx" | "number" | "percent";
type Cell = string | number | null;
export type ReportTable = {
  columns: { label: string; kind: Kind }[];
  // `href` links the row's first cell to the record behind it.
  rows: { cells: Cell[]; href?: string }[];
};

const SOURCE_LABELS: Record<Source, string> = {
  bank: "Bank deposit",
  reinvested: "Reinvestment",
  imported: "Imported record",
};
const ORIGIN_LABELS = {
  firstTime: "First-time partner",
  existing: "Existing partner",
  reinvested: "Reinvested at maturity",
};

const partnerHref = (owner: string | null) =>
  owner ? `/admin/partners/${owner}` : undefined;

// The records behind each report figure, for the detail pages and CSV files.
export function reportTable(
  data: ReportData,
  view: ReportView,
  from: string,
  to: string,
  today?: string,
): ReportTable {
  const bounds = dateBounds(from, to);
  const start = Date.parse(bounds.start);
  const end = Date.parse(bounds.end);
  const within = (time: number) => time >= start && time < end;
  const partner = { label: "Partner", kind: "text" } as const;

  if (view === "activations")
    return {
      columns: [
        partner,
        { label: "Activated", kind: "day" },
        { label: "Cycle", kind: "text" },
        { label: "Principal (UGX)", kind: "ugx" },
        { label: "Funded by", kind: "text" },
        { label: "Money from", kind: "text" },
      ],
      rows: data.placements
        .filter((item) => within(item.start))
        .sort((a, b) => a.start - b.start)
        .map((item) => ({
          href: partnerHref(item.owner),
          cells: [
            partnerName(data, item.owner),
            kampalaDay(item.start),
            item.cycle,
            item.principal,
            SOURCE_LABELS[item.source],
            ORIGIN_LABELS[placementOrigin(data, item, start)],
          ],
        })),
    };

  if (view === "cash-received")
    return {
      columns: [
        partner,
        { label: "Received", kind: "day" },
        { label: "Bank reference", kind: "text" },
        { label: "Amount (UGX)", kind: "ugx" },
        { label: "Cycle", kind: "text" },
        { label: "Activated", kind: "day" },
      ],
      rows: data.receipts
        .filter((row) => row.day >= from && row.day <= to)
        .sort((a, b) => a.day.localeCompare(b.day))
        .map((row) => {
          const placement = data.placementById.get(row.investmentId);
          return {
            href: partnerHref(placement?.owner ?? null),
            cells: [
              partnerName(data, placement?.owner ?? null),
              row.day,
              row.reference,
              row.amount,
              placement?.cycle ?? null,
              placement ? kampalaDay(placement.start) : null,
            ],
          };
        }),
    };

  if (view === "settlements")
    return {
      columns: [
        partner,
        { label: "Settled", kind: "day" },
        { label: "Choice", kind: "text" },
        { label: "Paid out (UGX)", kind: "ugx" },
        { label: "Reinvested (UGX)", kind: "ugx" },
      ],
      rows: data.settlements
        .filter((row) => within(row.at))
        .sort((a, b) => a.at - b.at)
        .map((row) => ({
          href: partnerHref(row.owner),
          cells: [
            partnerName(data, row.owner),
            kampalaDay(row.at),
            settlementLabel(row.kind),
            row.payout,
            row.reinvest,
          ],
        })),
    };

  if (view === "new-partners")
    return {
      columns: [
        partner,
        { label: "First placement", kind: "day" },
        { label: "Placed in period (UGX)", kind: "ugx" },
      ],
      rows: [...data.firstStart.entries()]
        .filter(([, first]) => within(first))
        .sort((a, b) => a[1] - b[1])
        .map(([owner, first]) => ({
          href: partnerHref(owner),
          cells: [
            partnerName(data, owner),
            kampalaDay(first),
            sum(
              data.placements
                .filter((item) => item.owner === owner && within(item.start))
                .map((item) => item.principal),
            ),
          ],
        })),
    };

  if (view === "partners") {
    const held = holdings(data, end);
    const total = sum(held.map((item) => item.principal));
    const active = new Set(held.map((item) => item.owner));
    const inactive = [...knownPartners(data, end, active)]
      .filter((owner) => !active.has(owner))
      .map((owner) => ({ owner, principal: 0, count: 0 }))
      .sort((a, b) =>
        partnerName(data, a.owner).localeCompare(partnerName(data, b.owner)),
      );
    return {
      columns: [
        partner,
        { label: "Status at period end", kind: "text" },
        { label: "Active placements", kind: "number" },
        { label: "Active principal (UGX)", kind: "ugx" },
        { label: "Share of active principal", kind: "percent" },
      ],
      rows: [...held, ...inactive].map((item) => ({
        href: partnerHref(item.owner),
        cells: [
          partnerName(data, item.owner),
          item.count ? "Active" : "No active investment",
          item.count,
          item.principal,
          item.count && total ? item.principal / total : null,
        ],
      })),
    };
  }

  if (view === "active-investments")
    return {
      columns: [
        partner,
        { label: "Cycle", kind: "text" },
        { label: "Principal (UGX)", kind: "ugx" },
        { label: "Started", kind: "day" },
        { label: "Maturity date", kind: "day" },
        { label: "At period end", kind: "text" },
      ],
      rows: data.placements
        .filter((item) => item.start < end && item.end > start)
        .sort((a, b) => a.start - b.start)
        .map((item) => ({
          href: partnerHref(item.owner),
          cells: [
            partnerName(data, item.owner),
            item.cycle,
            item.principal,
            kampalaDay(item.start),
            item.maturityDate,
            item.end >= end ? "Active" : "Matured",
          ],
        })),
    };

  if (view === "applications")
    return {
      columns: [
        { label: "Applicant", kind: "text" },
        { label: "Received", kind: "day" },
        { label: "Status", kind: "text" },
      ],
      rows: data.applications
        .filter((row) => within(row.at))
        .sort((a, b) => a.at - b.at)
        .map((row) => ({
          cells: [row.name, kampalaDay(row.at), row.status],
        })),
    };

  return {
    columns: [
      { label: "Month", kind: "text" },
      ...TREND_COLUMNS.map(({ label, kind }) => ({ label, kind })),
    ],
    rows: monthlyTrend(data, 12, today).map((month) => ({
      cells: [
        month.from.slice(0, 7) + (month.partial ? " (to date)" : ""),
        ...TREND_COLUMNS.map(({ key }) => month.metrics[key]),
      ],
    })),
  };
}

// Spreadsheet-safe CSV: quoted where needed, and text that a spreadsheet
// would run as a formula is neutralised with a leading apostrophe.
export function toCsv(table: ReportTable) {
  const text = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  const cell = (value: Cell, kind: Kind) =>
    value === null
      ? ""
      : typeof value === "string"
        ? text(value)
        : kind === "percent"
          ? (value * 100).toFixed(1)
          : String(Math.round(value * 100) / 100);
  return (
    "﻿" +
    [
      table.columns
        .map(({ label, kind }) =>
          text(kind === "percent" ? label + " (%)" : label),
        )
        .join(","),
      ...table.rows.map((row) =>
        row.cells
          .map((value, i) => cell(value, table.columns[i].kind))
          .join(","),
      ),
    ].join("\r\n") +
    "\r\n"
  );
}
