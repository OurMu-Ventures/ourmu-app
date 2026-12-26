import { describe, expect, it } from "vitest";

import {
  canChooseMaturity,
  investmentCycleTitle,
  investmentRecordedDate,
  isPastInvestment,
  maturityProgress,
  pendingReinvestmentCycle,
  pendingReinvestmentDue,
  pendingReinvestmentText,
  reinvestmentLinks,
} from "@/lib/investments";

const START = "2026-01-01T00:00:00.000Z";
const MATURITY = "2026-07-01T00:00:00.000Z"; // 181 days later
const MID = new Date((Date.parse(START) + Date.parse(MATURITY)) / 2).getTime();

describe("maturityProgress", () => {
  it("reads 100 for matured placements regardless of dates", () => {
    expect(maturityProgress(START, MATURITY, "matured", MID)).toBe(100);
    expect(maturityProgress(null, null, "matured")).toBe(100);
  });

  it("reads 0 before the start date", () => {
    expect(
      maturityProgress(START, MATURITY, "active", Date.parse(START) - 1),
    ).toBe(0);
  });

  it("reads 50 at the midpoint of the cycle", () => {
    expect(maturityProgress(START, MATURITY, "active", MID)).toBe(50);
  });

  it("reads 100 once maturity has passed", () => {
    expect(
      maturityProgress(START, MATURITY, "active", Date.parse(MATURITY) + 1),
    ).toBe(100);
  });

  it("reads 0 for missing or invalid dates", () => {
    expect(maturityProgress(null, MATURITY, "active", MID)).toBe(0);
    expect(maturityProgress(START, null, "active", MID)).toBe(0);
    expect(maturityProgress("not-a-date", MATURITY, "active", MID)).toBe(0);
  });
});

describe("canChooseMaturity", () => {
  const unpaid = {
    status: "matured",
    record_origin: "portal",
    payout_basis: "projected",
  };
  it("allows unpaid portal maturities awaiting a choice", () => {
    expect(canChooseMaturity(unpaid)).toBe(true);
    expect(canChooseMaturity(unpaid, "requested")).toBe(true);
  });
  it("excludes paid records regardless of origin", () => {
    for (const record_origin of ["portal", "legacy_import", "hybrid"]) {
      expect(
        canChooseMaturity({
          ...unpaid,
          record_origin,
          payout_basis: "reported_paid",
        }),
      ).toBe(false);
    }
  });
  it("excludes completed payouts and reinvestments even with projected payout basis", () => {
    expect(canChooseMaturity(unpaid, "fulfilled")).toBe(false);
  });
  it("excludes non-matured placements and permits unpaid imported maturities", () => {
    expect(canChooseMaturity({ ...unpaid, status: "active" })).toBe(false);
    expect(
      canChooseMaturity({ ...unpaid, record_origin: "legacy_import" }),
    ).toBe(true);
  });
});

describe("cycle labels and recorded payment dates", () => {
  it("uses the official cycle name and a neutral fallback for missing cycles", () => {
    expect(investmentCycleTitle(" October 2026 ")).toBe("October 2026 cycle");
    expect(investmentCycleTitle(null)).toBe("OURMU investment");
    expect(investmentCycleTitle(" ")).toBe("OURMU investment");
  });
  it("distinguishes receipt payment dates from entry dates and reinvestments", () => {
    expect(
      investmentRecordedDate(
        { source: "bank_activation", transaction_date: "2026-11-04" },
        "active",
        "2026-11-06",
      ),
    ).toEqual({ label: "Payment received", value: "2026-11-04" });
    expect(
      investmentRecordedDate(
        { source: "reinvestment", transaction_date: "2026-10-20" },
        "active",
        "2026-10-21",
      ),
    ).toEqual({ label: "Reinvested", value: "2026-10-20" });
  });
  it("does not invent a payment date for imports or acknowledgment receipts", () => {
    expect(
      investmentRecordedDate(null, "active", "2026-05-01"),
    ).toBeUndefined();
    expect(
      investmentRecordedDate(
        { source: "investment_record", transaction_date: "2026-05-01" },
        "active",
        "2026-05-01",
      ),
    ).toBeUndefined();
    expect(investmentRecordedDate(null, "reserved", "2026-11-04")).toEqual({
      label: "Reserved",
      value: "2026-11-04",
    });
  });
});

describe("pendingReinvestmentCycle", () => {
  const cycle = { name: "November 2026", maturity_date: "2027-04-30" };
  it.each(["requested", "processing"])(
    "includes %s reinvestments",
    (status) => {
      expect(
        pendingReinvestmentCycle({ status, choice: "reinvest_all" }, cycle),
      ).toBe(cycle);
    },
  );
  it.each(["fulfilled", "cancelled", "awaiting_partner_confirmation"])(
    "excludes %s instructions",
    (status) => {
      expect(
        pendingReinvestmentCycle({ status, choice: "reinvest_all" }, cycle),
      ).toBeNull();
    },
  );
  it("excludes full withdrawals, missing instructions and missing destinations", () => {
    expect(
      pendingReinvestmentCycle(
        { status: "requested", choice: "withdraw_all" },
        cycle,
      ),
    ).toBeNull();
    expect(pendingReinvestmentCycle(null, cycle)).toBeNull();
    expect(
      pendingReinvestmentCycle(
        { status: "processing", choice: "reinvest_all" },
        null,
      ),
    ).toBeNull();
  });
});

describe("isPastInvestment", () => {
  const base = {
    record_origin: "portal",
    payout_basis: "projected",
    offline_settlement_id: null,
  };
  it("keeps placements that are still running or awaiting a choice", () => {
    expect(isPastInvestment({ ...base, status: "reserved" })).toBe(false);
    expect(isPastInvestment({ ...base, status: "active" })).toBe(false);
    expect(isPastInvestment({ ...base, status: "matured" })).toBe(false);
    expect(isPastInvestment({ ...base, status: "matured" }, "requested")).toBe(false);
    expect(isPastInvestment({ ...base, status: "matured" }, "processing")).toBe(false);
  });
  it("treats finished placements as past", () => {
    expect(isPastInvestment({ ...base, status: "matured" }, "fulfilled")).toBe(true);
    expect(
      isPastInvestment({ ...base, status: "matured", payout_basis: "reported_paid" }),
    ).toBe(true);
    expect(
      isPastInvestment({ ...base, status: "matured", offline_settlement_id: "settle-1" }),
    ).toBe(true);
    expect(isPastInvestment({ ...base, status: "rejected" })).toBe(true);
    expect(isPastInvestment({ ...base, status: "expired" })).toBe(true);
  });
});

describe("pending reinvestment timing", () => {
  const cycle = {
    name: "December 2026",
    maturity_date: "2027-05-31",
    closes_at: "2026-12-20T20:59:59.999+00:00",
  };

  it("expects activation by the destination cycle's closing day", () => {
    const due = pendingReinvestmentDue(cycle, Date.parse("2026-12-20T20:00:00Z"));
    expect(due).toEqual({ expectedActiveBy: cycle.closes_at, overdue: false });
    expect(pendingReinvestmentText(cycle, due)).toBe(
      "Reinvestment pending — December 2026 cycle. Expected to be active by 20 Dec 2026. Expected maturity 31 May 2027. This has not yet become an active investment.",
    );
  });

  it("stops promising the date once it has passed", () => {
    const due = pendingReinvestmentDue(cycle, Date.parse("2026-12-20T21:00:00Z"));
    expect(due?.overdue).toBe(true);
    const text = pendingReinvestmentText(cycle, due);
    expect(text).toContain("It was expected to be active by 20 Dec 2026");
    expect(text).toContain("community@ourmu.org");
    expect(text).not.toContain("Expected to be active by");
  });

  it("states no date when the cycle has none", () => {
    expect(pendingReinvestmentDue(null)).toBeNull();
    expect(pendingReinvestmentDue({ closes_at: null })).toBeNull();
    expect(pendingReinvestmentText(cycle, null)).not.toContain("active by");
  });
});

describe("reinvestmentLinks", () => {
  const june = { id: "june", investment_cycles: { name: "June 2026" } };

  it("reads both directions from the reinvestment receipt", () => {
    expect(
      reinvestmentLinks({
        investment_receipts: { source: "reinvestment", original: june },
      }),
    ).toEqual({
      newDeposit: false,
      reinvestedFrom: { investmentId: "june", cycleTitle: "June 2026 cycle" },
      reinvestedInto: null,
    });
    expect(
      reinvestmentLinks({ reinvestment_receipts: [{ created: june }] })
        .reinvestedInto,
    ).toEqual({ investmentId: "june", cycleTitle: "June 2026 cycle" });
  });

  it("guesses nothing for imported or bank-funded records", () => {
    const none = { newDeposit: false, reinvestedFrom: null, reinvestedInto: null };
    expect(reinvestmentLinks({})).toEqual(none);
    expect(
      reinvestmentLinks({ investment_receipts: { source: "investment_record" } }),
    ).toEqual(none);
    expect(
      reinvestmentLinks({ investment_receipts: { source: "bank_activation" } }),
    ).toEqual({ ...none, newDeposit: true });
  });
});
