import { ugx } from "@/lib/format";
import { DEFAULT_INVESTMENT_LIMIT_UGX } from "@/lib/investment-limits";
import { MIN_INVESTMENT_UGX } from "@/lib/validation";
export type MaturityChoice =
  "withdraw_all" | "withdraw_roi_reinvest_principal" | "reinvest_all";

export type MaturityNoticeInput = {
  partnerName?: string;
  // The partner's own name for the investment, when they have set one.
  investmentName?: string;
  // The portal's default title, e.g. "July 2026 cycle".
  cycleTitle?: string;
  accountName?: string;
  principalUgx: number;
  projectedReturnUgx: number;
  projectedValueUgx: number;
  projectedPercent: number;
  maturityDate: string;
  payoutDate: string;
  // The cycle's recorded actual return, when one exists. It locks at
  // maturity, so a maturity notice quotes final figures.
  actualReturnUgx?: number | null;
  actualValueUgx?: number | null;
  actualPercent?: number | null;
  // Matured without a recorded cycle return.
  actualPending?: boolean;
};

export const MATURITY_CHOICES: {
  value: MaturityChoice;
  label: string;
  description: string;
}[] = [
  {
    value: "withdraw_all",
    label: "A. Bijjodolo payout",
    description: "You withdraw both your Principal and ROI.",
  },
  {
    value: "withdraw_roi_reinvest_principal",
    label: "B. Paka Paka payout",
    description: "Choose how much to withdraw and reinvest the rest.",
  },
  {
    value: "reinvest_all",
    label: "C. Dobolo Payout",
    description: "Re-Invest your ROI and Principal.",
  },
];

export function maturityChoiceLabel(choice: string): string {
  return (
    MATURITY_CHOICES.find((option) => option.value === choice)?.label ?? choice
  );
}

// Scheduled payout day: the 15th of the month after maturity.
export function maturityPayoutDateIso(maturityDateIso: string): string {
  const [year, month] = maturityDateIso.split("-").map(Number);
  const nextMonth = new Date(Date.UTC(year, month, 15));
  return nextMonth.toISOString().slice(0, 10);
}

export const PAKA_PAKA_EXPLANATION =
  "If the final return changes, both amounts will adjust proportionally. You’ll confirm the revised amounts before processing.";

// Match PostgreSQL numeric arithmetic at the database's eight-decimal scale.
function moneyUnits(value: number): bigint {
  if (!Number.isFinite(value) || value < 0 || value >= 1e21)
    throw new Error("Invalid amount");
  return BigInt(value.toFixed(8).replace(".", ""));
}

function moneyValue(value: bigint): number {
  return Number(value) / 100_000_000;
}

export function customWithdrawalError(
  amount: string,
  totalUgx: number,
  limitUgx = DEFAULT_INVESTMENT_LIMIT_UGX,
): string | null {
  if (!Number.isFinite(totalUgx) || totalUgx <= 0 || totalUgx >= 1e21)
    return "This investment total is unavailable. Please reload.";
  if (
    !/^\d+(?:\.\d{1,2})?$/.test(amount.trim()) ||
    !Number.isFinite(Number(amount))
  )
    return "Enter an amount to withdraw with up to two decimal places.";
  const [whole, fraction = ""] = amount.trim().split(".");
  const withdrawal =
    BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, "0"));
  const total = moneyUnits(totalUgx);
  if (withdrawal === 0n) return "Choose Dobolo to reinvest everything.";
  if (withdrawal >= total)
    return "Choose Bijjodolo to withdraw everything, or enter a smaller amount.";
  const remainder = total - withdrawal;
  if (remainder < moneyUnits(125_000) || remainder > moneyUnits(limitUgx))
    return `The amount reinvested must be between ${ugx(MIN_INVESTMENT_UGX)} and ${ugx(limitUgx)}.`;
  if (remainder % 1_000_000n !== 0n)
    return "The amount reinvested must have no more than two decimal places.";
  return null;
}

export type CustomMaturityBasis = {
  requestedWithdrawalUgx: number;
  projectedTotalUgx: number;
  projectedPayoutUgx?: number;
  projectedReinvestUgx?: number;
};

export type MaturityAmountAcceptance = {
  payoutUgx: number;
  reinvestUgx: number;
  acceptedOnCurrentRate?: boolean;
  proposedRoiUgx?: number | null;
  confirmedRoiUgx?: number | null;
};

// Mirrors the amount-confirmation branch in fulfill_maturity_instruction.
// Equal projections can settle directly; a changed return needs acceptance.
export function requiresMaturityAmountConfirmation(
  principalUgx: number,
  actualRoiUgx: number,
  acceptance: MaturityAmountAcceptance,
): boolean {
  try {
    const roi = moneyUnits(actualRoiUgx);
    if (acceptance.proposedRoiUgx != null)
      return (
        moneyUnits(acceptance.proposedRoiUgx) !== roi ||
        acceptance.confirmedRoiUgx == null ||
        moneyUnits(acceptance.confirmedRoiUgx) !== roi
      );
    if (acceptance.acceptedOnCurrentRate) return false;
    return (
      moneyUnits(acceptance.payoutUgx) +
        moneyUnits(acceptance.reinvestUgx) -
        moneyUnits(principalUgx) !==
      roi
    );
  } catch {
    return true;
  }
}

export function maturityInstructionTerms(
  choice: MaturityChoice,
  requestedWithdrawalUgx?: number | null,
): string | null {
  if (choice !== "withdraw_roi_reinvest_principal") return null;
  return requestedWithdrawalUgx == null
    ? "Original Paka Paka terms: withdraw ROI and reinvest principal."
    : PAKA_PAKA_EXPLANATION;
}

// Projected split for a choice, from the placement's own projected figures.
// The projected return is shown when the choice opens; fulfillment always
// uses the actual ROI recorded by an admin instead.
export function maturitySplits(
  principalUgx: number,
  projectedReturnUgx: number,
  choice: MaturityChoice,
  requestedWithdrawalUgx?: number | null,
): { payoutUgx: number; reinvestUgx: number } {
  if (choice === "withdraw_all")
    return { payoutUgx: principalUgx + projectedReturnUgx, reinvestUgx: 0 };
  if (
    choice === "withdraw_roi_reinvest_principal" &&
    requestedWithdrawalUgx != null
  )
    return {
      payoutUgx: requestedWithdrawalUgx,
      reinvestUgx: moneyValue(
        moneyUnits(principalUgx) +
          moneyUnits(projectedReturnUgx) -
          moneyUnits(requestedWithdrawalUgx),
      ),
    };
  if (choice === "withdraw_roi_reinvest_principal")
    return { payoutUgx: projectedReturnUgx, reinvestUgx: principalUgx };
  return { payoutUgx: 0, reinvestUgx: principalUgx + projectedReturnUgx };
}

// Fulfilled split for a choice, from the actual ROI recorded by an admin.
export function fulfilledSplits(
  principalUgx: number,
  actualRoiUgx: number,
  choice: MaturityChoice,
  customBasis?: CustomMaturityBasis,
): { payoutUgx: number; reinvestUgx: number } {
  if (choice === "withdraw_roi_reinvest_principal" && customBasis) {
    const total = moneyUnits(principalUgx) + moneyUnits(actualRoiUgx);
    const numerator = total * moneyUnits(customBasis.requestedWithdrawalUgx);
    const denominator = moneyUnits(customBasis.projectedTotalUgx) * 1_000_000n;
    if (denominator <= 0n) throw new Error("Invalid projected total");
    const payout = ((numerator + denominator / 2n) / denominator) * 1_000_000n;
    return {
      payoutUgx: moneyValue(payout),
      reinvestUgx: moneyValue(total - payout),
    };
  }
  if (choice === "withdraw_all")
    return { payoutUgx: principalUgx + actualRoiUgx, reinvestUgx: 0 };
  if (choice === "withdraw_roi_reinvest_principal")
    return { payoutUgx: actualRoiUgx, reinvestUgx: principalUgx };
  return { payoutUgx: 0, reinvestUgx: principalUgx + actualRoiUgx };
}

// Stored rows can be incomplete or corrupt. Never offer confirmation of an
// unavailable split, and let other instructions and email jobs continue.
export const UNAVAILABLE_MATURITY_AMOUNTS =
  "Amounts unavailable. Please ask our team to reopen this instruction for revision.";

export function safeFulfilledSplits(
  ...args: Parameters<typeof fulfilledSplits>
): ReturnType<typeof fulfilledSplits> | null {
  const [principal, roi, , basis] = args;
  const valid = (value: number) =>
    Number.isFinite(value) && value >= 0 && value < 1e21;
  if (!valid(principal) || !valid(roi) || principal + roi <= 0) return null;
  if (
    basis &&
    (!valid(basis.requestedWithdrawalUgx) ||
      !valid(basis.projectedTotalUgx) ||
      basis.projectedTotalUgx <= 0 ||
      basis.requestedWithdrawalUgx <= 0 ||
      basis.requestedWithdrawalUgx >= basis.projectedTotalUgx)
  )
    return null;
  if (
    basis &&
    [basis.projectedPayoutUgx, basis.projectedReinvestUgx].some(
      (value) => value !== undefined && !valid(value),
    )
  )
    return null;
  try {
    const split = fulfilledSplits(...args);
    return valid(split.payoutUgx) && valid(split.reinvestUgx) ? split : null;
  } catch {
    return null;
  }
}

// Pure composer for the maturity notice email body. Kept here (instead of
// the job runner) so the figures it quotes are unit-tested.
export function hasActualReturn(
  input: MaturityNoticeInput,
): input is MaturityNoticeInput & {
  actualReturnUgx: number;
  actualValueUgx: number;
  actualPercent: number;
} {
  return (
    input.actualReturnUgx != null &&
    input.actualValueUgx != null &&
    input.actualPercent != null
  );
}

export function maturityNoticeDetail(input: MaturityNoticeInput): string {
  const actual = hasActualReturn(input) ? input : null;
  const returnUgx = actual?.actualReturnUgx ?? input.projectedReturnUgx;
  const withdrawAll = maturitySplits(
    input.principalUgx,
    returnUgx,
    "withdraw_all",
  );
  const reinvestAll = maturitySplits(
    input.principalUgx,
    returnUgx,
    "reinvest_all",
  );
  const standing = actual
    ? `with an actual ${actual.actualPercent}% return of ${ugx(actual.actualReturnUgx)} ` +
      `(actual value ${ugx(actual.actualValueUgx)}). Originally projected return: ` +
      `${input.projectedPercent}% (${ugx(input.projectedReturnUgx)}).`
    : `with a projected ${input.projectedPercent}% return of ${ugx(input.projectedReturnUgx)} ` +
      `(projected value ${ugx(input.projectedValueUgx)}).`;
  const closing = actual
    ? "These amounts use the actual return recorded for your cycle."
    : input.actualPending
      ? "The actual return for your cycle is pending. You will confirm any revised amounts before anything is paid or reinvested."
      : "The amount actually paid follows the return recorded by the fund, which may differ from this projection.";
  const identity = [input.investmentName, input.cycleTitle]
    .filter(Boolean)
    .join(", ");
  return (
    `Hello ${input.partnerName?.trim() || "Partner"}. ` +
    (input.accountName ? `Investment account: ${input.accountName}. ` : "") +
    `Your OURMU investment ${identity ? `(${identity}) ` : ""}of ${ugx(input.principalUgx)} matured on ${input.maturityDate} ` +
    `${standing} Payouts are scheduled for ${input.payoutDate}. ` +
    `Record your choice on the investment page: ${maturityChoiceLabel("withdraw_all")} ` +
    `(${ugx(withdrawAll.payoutUgx)} payout). ${maturityChoiceLabel("withdraw_roi_reinvest_principal")} ` +
    (actual
      ? `(choose how much to withdraw and reinvest the rest). `
      : `(choose how much to withdraw and reinvest the rest; amounts adjust proportionally if the final return changes). `) +
    `${maturityChoiceLabel("reinvest_all")} (${ugx(reinvestAll.reinvestUgx)} reinvested). ` +
    closing
  );
}
// The ROI implied by an instruction's projected splits. Fulfillment uses
// the admin-recorded actual ROI; when it differs from this basis the
// partner must confirm the recalculated amounts before execution.
export function impliedProjectedRoi(
  principalUgx: number,
  projectedPayoutUgx: number,
  projectedReinvestUgx: number,
): number {
  return projectedPayoutUgx + projectedReinvestUgx - principalUgx;
}

// New portal cycles mature on the final calendar day of their month.
export function isMonthEndMaturity(maturityDateIso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(maturityDateIso)) return false;
  const [year, month, day] = maturityDateIso.split("-").map(Number);
  if (month < 1 || month > 12) return false;
  return day === new Date(Date.UTC(year, month, 0)).getUTCDate();
}
