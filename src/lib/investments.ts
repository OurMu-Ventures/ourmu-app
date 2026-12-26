import { date } from "@/lib/format";

// Time progress of an investment toward maturity, 0–100.
// Unlike the legacy app's hardcoded 180-day window, this uses each
// placement's real start and maturity dates. Matured placements and any
// placement past maturity read 100; missing or invalid dates read 0.
export function maturityProgress(
  startIso: string | null | undefined,
  maturityIso: string | null | undefined,
  status: string,
  nowMs = Date.now(),
): number {
  if (status === "matured") return 100;
  const start = startIso ? Date.parse(startIso) : NaN;
  const maturity = maturityIso ? Date.parse(maturityIso) : NaN;
  if (!Number.isFinite(start) || !Number.isFinite(maturity)) return 0;
  if (maturity <= start) return nowMs >= maturity ? 100 : 0;
  if (nowMs <= start) return 0;
  if (nowMs >= maturity) return 100;
  return Math.round(((nowMs - start) / (maturity - start)) * 100);
}

export function investmentTitle(
  alias: string | null | undefined,
  defaultTitle: string,
): string {
  return alias?.trim() || defaultTitle;
}

// Paid records and completed instructions are history, even when status remains matured.
export function canChooseMaturity(
  investment: {
    status: string;
    record_origin: string;
    payout_basis: string;
    offline_settlement_id?: string | null;
  },
  instructionStatus?: string | null,
): boolean {
  return (
    investment.status === "matured" &&
    investment.payout_basis !== "reported_paid" &&
    instructionStatus !== "fulfilled" &&
    !investment.offline_settlement_id
  );
}

// A past placement is finished from the partner's side: it matured and was
// paid out, reinvested or settled offline, or it never went ahead (rejected
// or expired). Placements still awaiting a maturity choice are not past.
export function isPastInvestment(
  investment: Parameters<typeof canChooseMaturity>[0],
  instructionStatus?: string | null,
): boolean {
  return (
    ["matured", "rejected", "expired"].includes(investment.status) &&
    !canChooseMaturity(investment, instructionStatus)
  );
}

// Cycle names are contractual labels; opening windows can start in the prior month.
export function investmentCycleTitle(name: string | null | undefined): string {
  return name?.trim() ? `${name.trim()} cycle` : "OURMU investment";
}

export function investmentRecordedDate(
  receipt: { source: string; transaction_date: string } | null | undefined,
  status: string,
  requestedAt: string,
): { label: string; value: string } | undefined {
  if (receipt?.source === "bank_activation")
    return { label: "Payment received", value: receipt.transaction_date };
  if (receipt?.source === "reinvestment")
    return { label: "Reinvested", value: receipt.transaction_date };
  if (status === "reserved") return { label: "Reserved", value: requestedAt };
  // Imported records have no verified payment date. Never infer one from entry time.
  return undefined;
}

// Only unfulfilled reinvestment choices with a known destination have a pending cycle.
export function pendingReinvestmentCycle<T>(
  instruction: { status: string; choice: string } | null | undefined,
  cycle: T | null | undefined,
): T | null {
  return instruction &&
    ["requested", "processing"].includes(instruction.status) &&
    instruction.choice !== "withdraw_all"
    ? (cycle ?? null)
    : null;
}

export type ReinvestmentDue = { expectedActiveBy: string; overdue: boolean };

// Reinvestments are activated by the day their destination cycle closes. Once
// that moment passes, the date is reported as missed, never as still expected.
export function pendingReinvestmentDue(
  cycle: { closes_at?: string | null } | null | undefined,
  nowMs = Date.now(),
): ReinvestmentDue | null {
  const closes = cycle?.closes_at ? Date.parse(cycle.closes_at) : NaN;
  if (!cycle?.closes_at || !Number.isFinite(closes)) return null;
  return { expectedActiveBy: cycle.closes_at, overdue: nowMs > closes };
}

export function pendingReinvestmentText(
  cycle: { name: string; maturity_date: string },
  due: ReinvestmentDue | null | undefined,
): string {
  const timing = !due
    ? ""
    : due.overdue
      ? ` It was expected to be active by ${date(due.expectedActiveBy)} and is taking longer than planned. Email community@ourmu.org if you have questions.`
      : ` Expected to be active by ${date(due.expectedActiveBy)}.`;
  return `Reinvestment pending — ${investmentCycleTitle(cycle.name)}.${timing} Expected maturity ${date(cycle.maturity_date)}. This has not yet become an active investment.`;
}

export type LinkedInvestment = { investmentId: string; cycleTitle: string };

type OneOrMany<T> = T | T[] | null | undefined;
type LinkedInvestmentRow = {
  id: string;
  investment_cycles: OneOrMany<{ name: string }>;
};

function first<T>(value: OneOrMany<T>): T | null {
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

function linkedInvestment(
  row: OneOrMany<LinkedInvestmentRow>,
): LinkedInvestment | null {
  const investment = first(row);
  return investment
    ? {
        investmentId: investment.id,
        cycleTitle: investmentCycleTitle(
          first(investment.investment_cycles)?.name,
        ),
      }
    : null;
}

// Both directions come from the reinvestment receipt, which portal and offline
// reinvestments both issue. Records without one show no link; none is guessed.
export function reinvestmentLinks(item: {
  investment_receipts?: OneOrMany<{
    source: string;
    original?: OneOrMany<LinkedInvestmentRow>;
  }>;
  reinvestment_receipts?: OneOrMany<{
    created?: OneOrMany<LinkedInvestmentRow>;
  }>;
}): {
  newDeposit: boolean;
  reinvestedFrom: LinkedInvestment | null;
  reinvestedInto: LinkedInvestment | null;
} {
  const receipt = first(item.investment_receipts);
  return {
    newDeposit: receipt?.source === "bank_activation",
    reinvestedFrom:
      receipt?.source === "reinvestment"
        ? linkedInvestment(receipt.original)
        : null,
    reinvestedInto: linkedInvestment(
      first(item.reinvestment_receipts)?.created,
    ),
  };
}
