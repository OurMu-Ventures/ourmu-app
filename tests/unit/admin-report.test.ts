import { describe, expect, it, vi } from "vitest";
import { createClient } from "@supabase/supabase-js";
import type { Database } from "@/lib/database.types";
import { loadPeriodImpact, loadPeriodReport } from "@/lib/admin-report";
import { dateBounds, reportPeriod } from "@/lib/report-period";

vi.mock("server-only", () => ({}));

describe("report periods", () => {
  it("defaults to Kampala month to date and compares complete calendar months", () => {
    const period = reportPeriod({}, "2026-01-03");
    expect(period).toMatchObject({
      from: "2026-01-01",
      to: "2026-01-03",
      previousFrom: "2025-12-29",
      previousTo: "2025-12-31",
    });
    expect(reportPeriod(period.presets[1], period.today)).toMatchObject({
      previousFrom: "2025-11-01",
      previousTo: "2025-11-30",
    });
  });
  it("includes the whole final day across a leap day", () => {
    expect(dateBounds("2024-02-28", "2024-02-29")).toEqual({
      start: "2024-02-28T00:00:00+03:00",
      end: "2024-03-01T00:00:00+03:00",
    });
  });
  it.each([
    { from: "2026-02-30", to: "2026-03-01" },
    { from: "2026-03-02", to: "2026-03-01" },
    { from: "2026-03-01", to: "2027-01-01" },
    { from: ["2026-03-01"] },
  ])("rejects invalid ranges", (query) => {
    expect(reportPeriod(query, "2026-12-02").invalid).toBe(true);
  });
});

describe("period report queries", () => {
  it("queries by event time and reconciles eligible placements to cycle totals across pages", async () => {
    const rows = ["portal", "legacy_import", "legacy_import"].map(
      (record_origin, i) => ({
        id: String(i),
        cycle_id: "c",
        investment_cycles: { name: "Autumn" },
        principal_ugx: 125.5,
        record_origin,
        import_batches: i === 1 ? { status: "accepted" } : null,
      }),
    );
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const applications = url.pathname.endsWith("/investor_applications");
      const field = applications ? "created_at" : "activated_at";
      expect(url.searchParams.getAll(field)).toEqual([
        "gte.2026-10-01T00:00:00+03:00",
        "lt.2026-11-01T00:00:00+03:00",
      ]);
      if (applications) {
        expect(init?.method).toBe("HEAD");
        return new Response(null, { headers: { "content-range": "0-3/4" } });
      }
      expect(url.searchParams.get("is_test")).toBe("eq.false");
      expect(url.searchParams.get("administratively_archived_at")).toBe(
        "is.null",
      );
      const offset = Number(url.searchParams.get("offset"));
      const page = rows.slice(offset, offset + 2);
      return Response.json(page, {
        headers: { "content-range": `${offset}-${offset + page.length - 1}/3` },
      });
    };
    const admin = createClient<Database>("http://localhost:54321", "fixture", {
      global: { fetch: fetcher },
    });
    expect(await loadPeriodReport(admin, "2026-10-01", "2026-10-31")).toEqual({
      count: 2,
      principal: 251,
      applications: 4,
      cycles: [["c", { name: "Autumn", count: 2, principal: 251 }]],
    });
  });
});

it("distinguishes period activity from period-end partner status and reconciles cash sources", async () => {
  const fixture = {
    profiles: [
      { id: "a", created_at: "2026-09-01" },
      { id: "b", created_at: "2026-10-03" },
    ],
    investments: [
      {
        id: "1",
        investor_id: "a",
        status: "matured",
        matured_at: "2026-10-20T00:00:00Z",
      },
      { id: "2", investor_id: "b", status: "active" },
      { id: "3", investor_id: "b", status: "active" },
    ],
    bank_receipts: [{ id: "4", received_amount_ugx: 300 }],
    maturity_instructions: [
      { id: "5", actual_payout_ugx: 120, actual_reinvest_ugx: 80 },
    ],
    offline_reinvestment_authorizations: [{ id: "6", amount_ugx: 20 }],
  };
  const admin = createClient<Database>("http://localhost:54321", "fixture", {
    global: {
      fetch: async (input) => {
        const table = new URL(String(input)).pathname
          .split("/")
          .at(-1) as keyof typeof fixture;
        const rows = fixture[table];
        return Response.json(rows, {
          headers: { "content-range": `0-${rows.length - 1}/${rows.length}` },
        });
      },
    },
  });
  expect(await loadPeriodImpact(admin, "2026-10-01", "2026-10-31")).toEqual({
    newCash: 300,
    withdrawn: 120,
    reinvested: 100,
    newPartners: 1,
    activePartners: 1,
    inactivePartners: 1,
    activeInvestments: 3,
  });
});
