import { describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { loadReportData } from "@/lib/admin-report";
import {
  buildReportData,
  change,
  monthlyTrend,
  periodMetrics,
  reportTable,
  toCsv,
} from "@/lib/report-metrics";
import {
  dateBounds,
  kampalaDay,
  recentMonths,
  reportPeriod,
  reportSince,
} from "@/lib/report-period";
import { reportRows } from "./report-fixture";

vi.mock("server-only", () => ({}));

const compare = (from: string, to: string, today = "2026-12-02") => {
  const period = reportPeriod({ from, to }, today);
  return `${period.previousFrom}..${period.previousTo}`;
};

describe("report periods", () => {
  it("defaults to Kampala month to date against the same days last month", () => {
    expect(reportPeriod({}, "2026-12-02")).toMatchObject({
      from: "2026-12-01",
      to: "2026-12-02",
      previousFrom: "2026-11-01",
      previousTo: "2026-11-02",
      invalid: false,
    });
  });
  it.each([
    ["whole month", "2026-11-01", "2026-11-30", "2026-10-01..2026-10-31"],
    [
      "month after February",
      "2026-03-01",
      "2026-03-31",
      "2026-02-01..2026-02-28",
    ],
    [
      "days February lacks",
      "2026-03-01",
      "2026-03-30",
      "2026-02-01..2026-02-28",
    ],
    ["whole quarter", "2026-07-01", "2026-09-30", "2026-04-01..2026-06-30"],
    ["quarter to date", "2026-10-01", "2026-12-02", "2026-07-01..2026-09-02"],
    ["year to date", "2026-01-01", "2026-12-02", "2025-01-01..2025-12-02"],
    ["whole year", "2025-01-01", "2025-12-31", "2024-01-01..2024-12-31"],
    ["leap day", "2024-01-01", "2024-02-29", "2023-01-01..2023-02-28"],
    [
      "year to date before a leap day",
      "2025-01-01",
      "2025-02-28",
      "2024-01-01..2024-02-28",
    ],
    [
      "whole leap February",
      "2024-02-01",
      "2024-02-29",
      "2024-01-01..2024-01-31",
    ],
    [
      "month after a leap February",
      "2024-03-01",
      "2024-03-31",
      "2024-02-01..2024-02-29",
    ],
    [
      "twelve whole months ending in February",
      "2024-03-01",
      "2025-02-28",
      "2023-03-01..2024-02-29",
    ],
    ["January to date", "2026-01-01", "2026-01-15", "2025-12-01..2025-12-15"],
    ["more than a year", "2025-01-01", "2026-03-31", "2023-10-01..2024-12-31"],
    ["arbitrary days", "2026-11-10", "2026-11-19", "2026-10-31..2026-11-09"],
  ])(
    "compares a %s with the matching earlier period",
    (_, from, to, expected) => {
      expect(compare(from, to)).toBe(expected);
    },
  );
  it("never lets the comparison overlap the selection", () => {
    for (const [from, to] of [
      ["2025-01-01", "2026-03-31"],
      ["2026-01-01", "2026-12-02"],
      ["2026-03-15", "2026-11-30"],
    ])
      expect(reportPeriod({ from, to }, "2026-12-02").previousTo < from).toBe(
        true,
      );
  });
  it("includes the whole final day across a leap day", () => {
    expect(dateBounds("2024-02-28", "2024-02-29")).toEqual({
      start: "2024-02-28T00:00:00+03:00",
      end: "2024-03-01T00:00:00+03:00",
    });
  });
  it("reads an instant as its Kampala day", () => {
    expect(kampalaDay(Date.parse("2026-12-31T21:00:00Z"))).toBe("2027-01-01");
    expect(kampalaDay(Date.parse("2026-12-31T20:59:59Z"))).toBe("2026-12-31");
  });
  it("reads records from the comparison or the trend, whichever starts first", () => {
    expect(reportSince(reportPeriod({}, "2026-12-02"))).toBe("2025-12-01");
    expect(
      reportSince(
        reportPeriod({ from: "2026-01-01", to: "2026-12-02" }, "2026-12-02"),
      ),
    ).toBe("2025-01-01");
  });
  it("lists recent months and marks the current one partial", () => {
    expect(recentMonths(3, "2027-01-15")).toEqual([
      { from: "2026-11-01", to: "2026-11-30", partial: false },
      { from: "2026-12-01", to: "2026-12-31", partial: false },
      { from: "2027-01-01", to: "2027-01-15", partial: true },
    ]);
    // The last day of a month is still under way.
    expect(recentMonths(1, "2026-02-28")[0]).toEqual({
      from: "2026-02-01",
      to: "2026-02-28",
      partial: true,
    });
  });
  it.each([
    { from: "2026-02-30", to: "2026-03-01" },
    { from: "2026-03-02", to: "2026-03-01" },
    { from: "2026-03-01", to: "2027-01-01" },
    { from: "1000-01-01", to: "2026-03-01" },
    { from: "2026-03-01" },
    { from: ["2026-03-01"] },
  ])("rejects invalid ranges", (query) => {
    expect(reportPeriod(query, "2026-12-02").invalid).toBe(true);
  });
});

describe("period figures", () => {
  const data = buildReportData(reportRows);
  const october = periodMetrics(data, "2026-10-01", "2026-10-31");
  const september = periodMetrics(data, "2026-09-01", "2026-09-30");

  it("counts activations and splits the principal by where it came from", () => {
    expect(october).toMatchObject({
      principal: 4_250_000,
      count: 4,
      medianPlacement: 1_000_000,
      importedPrincipal: 0,
      origin: {
        firstTime: 2_000_000,
        existing: 250_000,
        reinvested: 2_000_000,
      },
      cycles: [
        { id: "october", name: "October", count: 4, principal: 4_250_000 },
      ],
      applications: 2,
    });
    const { firstTime, existing, reinvested } = october.origin;
    expect(firstTime + existing + reinvested).toBe(october.principal);
  });
  it("counts imported placements on their recorded start and drops unaccepted ones", () => {
    expect(periodMetrics(data, "2026-07-01", "2026-07-31")).toMatchObject({
      principal: 3_000_000,
      count: 1,
      importedPrincipal: 3_000_000,
      newPartners: 1,
    });
    expect(data.placements.map((item) => item.id)).not.toContain("i5");
  });
  it("reconciles cash received with principal activated", () => {
    expect(october).toMatchObject({
      newCash: 650_000,
      receivedActivatedElsewhere: 400_000,
      activatedReceivedElsewhere: 2_000_000,
      withdrawn: 1_000_000,
      reinvested: 2_000_000,
    });
    // Bank-funded principal activated in October: Ben's and Ada's deposits.
    expect(
      october.newCash -
        october.receivedActivatedElsewhere +
        october.activatedReceivedElsewhere,
    ).toBe(2_250_000);
    expect(september.newCash).toBe(3_000_000);
    expect(data.cashRecordsFrom).toBe("2026-09-10");
  });
  it("measures retention by the partner's maturity choice", () => {
    expect(october.retention).toBeCloseTo(2 / 3);
    expect(
      october.choices.map(({ kind, count, payout, reinvest }) => [
        kind,
        count,
        payout,
        reinvest,
      ]),
    ).toEqual([
      ["offline", 1, 0, 1_500_000],
      ["withdraw_roi_reinvest_principal", 1, 800_000, 500_000],
      ["withdraw_all", 1, 200_000, 0],
    ]);
    expect(october.choices[1].label).toContain("Paka Paka");
    expect(september.retention).toBeNull();
  });
  it("counts every partner once, with or without a portal account", () => {
    expect(october).toMatchObject({
      newPartners: 1,
      activePartners: 3,
      // Dee has a profile and no placement. The closed account is left out.
      inactivePartners: 1,
      activeInvestments: 6,
      activePrincipal: 7_250_000,
      topShare: 1,
    });
    expect(october.topPartners[0]).toMatchObject({
      owner: "legacy/l1",
      name: "Legacy One",
      principal: 4_500_000,
    });
    // Ada's linked imported placement belongs to her profile, so her first
    // placement is the June import, not her September portal one.
    expect(data.firstStart.get("profile/a")).toBe(
      Date.parse("2026-06-01T00:00:00+03:00"),
    );
    expect(september).toMatchObject({ newPartners: 0, activePartners: 2 });
  });
  it("leaves out partners whose import is still staged", () => {
    expect(data.partners.has("profile/s")).toBe(false);
    expect(data.partners.has("legacy/l3")).toBe(false);
  });
  it("counts a closed account until the day it was closed", () => {
    // Closed on 15 October: a partner without an active investment at the
    // end of September, gone by the end of October.
    expect(september.inactivePartners).toBe(2);
    expect(october.inactivePartners).toBe(1);
    expect(
      periodMetrics(data, "2026-10-01", "2026-10-14").inactivePartners,
    ).toBe(2);
  });
  it("ends a matured import on its maturity date when no time was recorded", () => {
    expect(data.placementById.get("i6")?.end).toBe(
      Date.parse("2026-09-30T00:00:00+03:00"),
    );
  });
  it("reports change only where there is a base", () => {
    expect(change(150, 100)).toBe(0.5);
    expect(change(50, 100)).toBe(-0.5);
    expect(change(50, 0)).toBeNull();
  });
  it("builds a monthly trend with no change on the unfinished month", () => {
    const trend = monthlyTrend(data, 3, "2026-11-15");
    expect(trend.map((month) => month.from)).toEqual([
      "2026-09-01",
      "2026-10-01",
      "2026-11-01",
    ]);
    expect(trend[1].metrics.principal).toBe(4_250_000);
    expect(trend[1].previous?.principal).toBe(1_000_000);
    expect(trend[2].partial).toBe(true);
    expect(trend[2].previous).toBeNull();
  });
});

describe("records behind the figures", () => {
  const data = buildReportData(reportRows);
  const table = (view: Parameters<typeof reportTable>[1]) =>
    reportTable(data, view, "2026-10-01", "2026-10-31", "2026-11-15");

  it("lists partners at period end, largest holding first", () => {
    expect(table("partners").rows).toEqual([
      {
        href: "/admin/partners/legacy/l1",
        cells: ["Legacy One", "Active", 2, 4_500_000, 4_500_000 / 7_250_000],
      },
      {
        href: "/admin/partners/profile/b",
        cells: ["Ben", "Active", 1, 2_000_000, 2_000_000 / 7_250_000],
      },
      {
        href: "/admin/partners/profile/a",
        cells: ["Ada", "Active", 2, 750_000, 750_000 / 7_250_000],
      },
      {
        href: "/admin/partners/profile/d",
        cells: ["Dee", "No active investment", 0, 0, null],
      },
    ]);
  });
  it("matches each list to its headline figure", () => {
    const october = periodMetrics(data, "2026-10-01", "2026-10-31");
    expect(table("activations").rows).toHaveLength(october.count);
    expect(table("active-investments").rows).toHaveLength(
      october.activeInvestments,
    );
    expect(table("new-partners").rows).toEqual([
      {
        href: "/admin/partners/profile/b",
        cells: ["Ben", "2026-10-05", 2_000_000],
      },
    ]);
    expect(table("cash-received").rows.map((row) => row.cells)).toEqual([
      ["Ada", "2026-10-12", "REF9", 250_000, "October", "2026-10-12"],
      ["Ben", "2026-10-31", "REF8", 400_000, "November", "2026-11-02"],
    ]);
    expect(table("settlements").rows).toHaveLength(3);
    expect(table("applications").rows).toHaveLength(october.applications);
    expect(table("trend").rows).toHaveLength(12);
    expect(table("activations").rows[0].cells).toEqual([
      "Ben",
      "2026-10-05",
      "October",
      2_000_000,
      "Bank deposit",
      "First-time partner",
    ]);
  });
  it("writes spreadsheet-safe CSV", () => {
    expect(
      toCsv({
        columns: [
          { label: "Partner", kind: "text" },
          { label: "Amount (UGX)", kind: "ugx" },
          { label: "Share", kind: "percent" },
        ],
        rows: [
          { cells: ['Okello, "Sam"', 1250000.5, 0.1234] },
          { cells: ["=HYPERLINK(1)", 0.1 + 0.2, null] },
        ],
      }),
    ).toBe(
      '﻿Partner,Amount (UGX),Share (%)\r\n"Okello, ""Sam""",1250000.5,12.3\r\n\'=HYPERLINK(1),0.3,\r\n',
    );
    expect(toCsv(table("applications"))).toContain("'=Fay,2026-10-31,approved");
  });
});

describe("report queries", () => {
  it("loads complete, non-test, unarchived records across pages", async () => {
    const seen = new Map<string, URLSearchParams>();
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const table = url.pathname.split("/").at(-1) as string;
      seen.set(table, url.searchParams);
      const rows = {
        investments: reportRows.investments,
        legacy_partner_identities: reportRows.identities,
        profiles: reportRows.profiles,
        account_closure_requests: reportRows.closures,
        bank_receipts: reportRows.receipts,
        maturity_instructions: reportRows.settlements,
        offline_reinvestment_authorizations: reportRows.offline,
        investor_applications: reportRows.applications,
      }[table] as { id: string }[];
      const offset = Number(url.searchParams.get("offset"));
      // Serve short pages so the loader has to keep reading to the count.
      const page = rows.slice(offset, offset + 2);
      return Response.json(page, {
        headers: {
          "content-range": `${offset}-${offset + page.length - 1}/${rows.length}`,
        },
      });
    };
    const admin = createClient<Database>("http://localhost:54321", "fixture", {
      global: { fetch: fetcher },
    });
    const data = await loadReportData(admin, "2025-11-01");
    expect(periodMetrics(data, "2026-10-01", "2026-10-31").principal).toBe(
      4_250_000,
    );

    const investments = seen.get("investments")!;
    expect(investments.get("is_test")).toBe("eq.false");
    expect(investments.get("administratively_archived_at")).toBe("is.null");
    expect(investments.get("status")).toBe("in.(active,matured)");
    // Imported records have no activation time, so it must not filter them out.
    expect(investments.has("activated_at")).toBe(false);
    // Applications are only read from the earliest day the page shows.
    expect(seen.get("investor_applications")!.get("created_at")).toBe(
      "gte.2025-11-01T00:00:00+03:00",
    );
    expect(seen.get("account_closure_requests")!.get("status")).toBe(
      "eq.resolved",
    );
    expect(seen.get("profiles")!.get("is_test")).toBe("eq.false");
    for (const table of [
      "bank_receipts",
      "maturity_instructions",
      "offline_reinvestment_authorizations",
    ]) {
      expect(seen.get(table)!.get("investments.is_test")).toBe("eq.false");
      expect(
        seen.get(table)!.get("investments.administratively_archived_at"),
      ).toBe("is.null");
    }
    expect(seen.get("maturity_instructions")!.get("status")).toBe(
      "eq.fulfilled",
    );
    expect(seen.get("offline_reinvestment_authorizations")!.get("status")).toBe(
      "eq.fulfilled",
    );
  });
  it("fails rather than report from an incomplete read", async () => {
    const admin = createClient<Database>("http://localhost:54321", "fixture", {
      global: {
        fetch: async () =>
          Response.json({ message: "Unavailable" }, { status: 500 }),
      },
    });
    await expect(loadReportData(admin, "2025-11-01")).rejects.toThrow();
  });
});
