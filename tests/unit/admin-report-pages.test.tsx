// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildReportData } from "@/lib/report-metrics";
import { reportRows } from "./report-fixture";

const state = vi.hoisted(() => ({
  loads: 0,
  audits: [] as Array<Record<string, unknown>>,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({
  requireAdmin: async () => ({ id: "admin-1" }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({}) }));
vi.mock("@/lib/admin-report", () => ({
  loadReportData: async () => {
    state.loads++;
    return buildReportData(reportRows);
  },
}));
vi.mock("@/lib/db", () => ({
  requestId: () => "00000000-0000-4000-8000-000000000000",
  audit: async (event: Record<string, unknown>) => {
    state.audits.push(event);
  },
}));

import { date } from "@/lib/format";
import ReportsPage from "@/app/(admin)/admin/(console)/reports/page";
import ReportDetailsPage from "@/app/(admin)/admin/(console)/reports/details/page";
import { GET } from "@/app/(admin)/admin/(console)/reports/export/route";

const october = { from: "2026-10-01", to: "2026-10-31" };
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  state.loads = 0;
  state.audits = [];
});
afterEach(() => vi.useRealTimers());

describe("investment activity report", () => {
  it("shows the period, its comparison and a link behind each figure", async () => {
    const html = renderToStaticMarkup(
      await ReportsPage({ searchParams: Promise.resolve(october) }),
    );
    expect(html).toContain(`${date("2026-10-01")} – ${date("2026-10-31")}`);
    expect(html).toContain(`${date("2026-09-01")} – ${date("2026-09-30")}`);
    expect(html).toContain(
      'href="/admin/reports/details?view=activations&amp;from=2026-10-01&amp;to=2026-10-31"',
    );
    // Principal activated: 4.25m against September's 1m.
    expect(html).toContain("UGX 4,250,000.00");
    expect(html).toContain("Previous period · UGX 1,000,000.00 (+325%)");
    expect(html).toContain("66.7%");
    expect(html).toContain("Offline reinvestment");
    expect(html).toContain('href="/admin/partners/legacy/l1"');
    expect(html).toContain(
      "UGX 400,000.00 received in this period was activated outside it",
    );
    expect(html).toContain("Last 12 months");
    expect(html).toContain(
      'href="/admin/reports/export?view=trend&amp;from=2026-10-01&amp;to=2026-10-31"',
    );
    // Cash records begin on 10 September, partway through the comparison.
    expect(html).toContain(
      "during the comparison period, so cash figures and retention are shown without a comparison",
    );
    expect(html).not.toContain("Previous period · UGX 3,000,000.00");
  });
  it("compares cash once the comparison period is fully recorded", async () => {
    const html = renderToStaticMarkup(
      await ReportsPage({
        searchParams: Promise.resolve({ from: "2026-11-01", to: "2026-11-30" }),
      }),
    );
    expect(html).toContain("Previous period · UGX 650,000.00 (-100%)");
    expect(html).not.toContain("Cash records begin");
  });
  it("says when a period starts before the portal's cash records", async () => {
    const html = renderToStaticMarkup(
      await ReportsPage({
        searchParams: Promise.resolve({ from: "2026-01-01", to: "2026-12-02" }),
      }),
    );
    expect(html).toContain(`Cash records begin on ${date("2026-09-10")}`);
    expect(html).toContain(`${date("2025-01-01")} – ${date("2025-12-02")}`);
  });
  it("defaults to month to date and marks that preset as current", async () => {
    const html = renderToStaticMarkup(
      await ReportsPage({ searchParams: Promise.resolve({}) }),
    );
    expect(html).toContain(
      '<a aria-current="true" href="/admin/reports?from=2026-12-01&amp;to=2026-12-02">Month to date</a>',
    );
    expect(html).toContain("No placements were activated during this period.");
    expect(html).toContain("No maturities were settled during this period.");
  });
  it("asks for valid dates without loading any figures", async () => {
    const html = renderToStaticMarkup(
      await ReportsPage({
        searchParams: Promise.resolve({ from: "2026-13-01", to: "2026-12-01" }),
      }),
    );
    expect(html).toContain("Choose a valid start and end date");
    expect(state.loads).toBe(0);
  });
});

describe("records behind a figure", () => {
  it("lists the records with a CSV link and a way back", async () => {
    const html = renderToStaticMarkup(
      await ReportDetailsPage({
        searchParams: Promise.resolve({ view: "partners", ...october }),
      }),
    );
    expect(html).toContain("Partners at period end");
    expect(html).toContain("4 records");
    expect(html).toContain(
      '<a href="/admin/partners/legacy/l1">Legacy One</a>',
    );
    expect(html).toContain("No active investment");
    expect(html).toContain("62.1%");
    expect(html).toContain(
      'href="/admin/reports/export?view=partners&amp;from=2026-10-01&amp;to=2026-10-31"',
    );
    expect(html).toContain(
      'href="/admin/reports?from=2026-10-01&amp;to=2026-10-31"',
    );
  });
  it("rejects an unknown list", async () => {
    await expect(
      ReportDetailsPage({
        searchParams: Promise.resolve({ view: "passwords", ...october }),
      }),
    ).rejects.toThrow();
  });
});

describe("CSV export", () => {
  const get = (query: string) =>
    GET(new Request(`http://localhost/admin/reports/export?${query}`));

  it("downloads the records and writes the download to the audit log", async () => {
    const response = await get("view=partners&from=2026-10-01&to=2026-10-31");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(
      "text/csv; charset=utf-8",
    );
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="ourmu-partners-2026-10-01-to-2026-10-31.csv"',
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const bytes = new Uint8Array(await response.arrayBuffer());
    // The byte-order mark makes Excel read the file as UTF-8.
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const lines = new TextDecoder().decode(bytes).split("\r\n");
    expect(lines[0]).toBe(
      "Partner,Status at period end,Active placements,Active principal (UGX),Share of active principal (%)",
    );
    expect(lines[1]).toBe("Legacy One,Active,2,4500000,62.1");
    expect(lines[4]).toBe("Dee,No active investment,0,0,");
    expect(state.audits).toEqual([
      {
        actorId: "admin-1",
        action: "report.exported",
        entityType: "report",
        requestId: "00000000-0000-4000-8000-000000000000",
        metadata: {
          view: "partners",
          from: "2026-10-01",
          to: "2026-10-31",
          rows: 4,
        },
      },
    ]);
  });
  it("names and audits a trend export by the months it covers", async () => {
    const response = await get("view=trend&from=2020-01-01&to=2020-01-31");
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="ourmu-trend-2026-01-01-to-2026-12-02.csv"',
    );
    expect(state.audits[0].metadata).toEqual({
      view: "trend",
      from: "2026-01-01",
      to: "2026-12-02",
      rows: 12,
    });
  });
  it.each([
    "view=passwords&from=2026-10-01&to=2026-10-31",
    "view=partners&from=2026-10-31&to=2026-10-01",
    "from=2026-10-01&to=2026-10-31",
  ])("refuses an unknown report or period: %s", async (query) => {
    const response = await get(query);
    expect(response.status).toBe(400);
    expect(state.loads).toBe(0);
    expect(state.audits).toEqual([]);
  });
});
