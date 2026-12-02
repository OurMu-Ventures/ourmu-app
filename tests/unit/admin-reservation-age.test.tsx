// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/components/NewsletterReadingAnalytics", () => ({
  NewsletterReadingAnalytics: () => null,
}));

const state = vi.hoisted(() => ({
  oldest: null as { requested_at: string } | null,
  calls: [] as Array<{ method: string; args: unknown[] }>,
  error: false,
  closureError: false,
  reportError: false,
  closures: [] as Array<{
    id: string;
    user_id: string;
    reason: string | null;
    profiles: { legal_name: string; email: string };
  }>,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/actions/admin", () => ({ resolveClosure: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/components/SubmitButton", () => ({
  SubmitButton: () => <button>Submit</button>,
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      let selection = "";
      const query = {
        select: (value: string) => {
          selection = value;
          state.calls.push({ method: "select", args: [table, value] });
          return query;
        },
        eq: (...args: unknown[]) => {
          state.calls.push({ method: "eq", args });
          return query;
        },
        gte: () => query,
        lt: () => query,
        range: () =>
          state.reportError
            ? Promise.resolve({
                data: null,
                count: null,
                error: { message: "Unavailable" },
              })
            : query,
        in: () => query,
        is: () => query,
        neq: () => query,
        lte: () => query,
        order: (...args: unknown[]) => {
          state.calls.push({ method: "order", args });
          return query;
        },
        limit: (...args: unknown[]) => {
          state.calls.push({ method: "limit", args });
          return query;
        },
        maybeSingle: async () => ({
          data: selection === "requested_at" ? state.oldest : null,
          error:
            selection === "requested_at" && state.error
              ? { message: "Unavailable" }
              : null,
        }),
        then: (resolve: (result: unknown) => unknown) =>
          Promise.resolve(
            table === "account_closure_requests"
              ? {
                  data: state.closureError ? null : state.closures,
                  error: state.closureError
                    ? { code: "PGRST201", message: "Ambiguous relationship" }
                    : null,
                }
              : { data: [], count: 0 },
          ).then(resolve),
      };
      return query;
    },
  }),
}));
import { date } from "@/lib/format";
import AdminPage from "@/app/(admin)/admin/(console)/page";
const renderPage = () => AdminPage({ searchParams: Promise.resolve({}) });
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-03T12:00:00Z"));
  state.oldest = null;
  state.calls = [];
  state.error = false;
  state.reportError = false;
  state.closureError = false;
  state.closures = [];
});
afterEach(() => vi.useRealTimers());
describe("pending reservation aging", () => {
  it("shows no oldest age for an empty queue", async () => {
    const html = renderToStaticMarkup(await renderPage());
    expect(html).toContain("Oldest pending: <strong>None</strong>");
  });
  it("highlights the three-day review threshold and loads the oldest non-test pending reservation", async () => {
    state.oldest = { requested_at: "2026-09-30T12:00:00Z" };
    const html = renderToStaticMarkup(await renderPage());
    expect(html).toContain("Oldest pending: <strong>3 days</strong>");
    expect(html).toContain('class="notice">Review pending reservations daily');
    expect(state.calls).toContainEqual({
      method: "eq",
      args: ["status", "reserved"],
    });
    expect(state.calls).toContainEqual({
      method: "eq",
      args: ["is_test", false],
    });
    expect(state.calls).toContainEqual({
      method: "order",
      args: ["requested_at", { ascending: true }],
    });
    expect(state.calls).toContainEqual({ method: "limit", args: [1] });
  });
  it("does not present a query failure as an empty queue", async () => {
    state.error = true;
    await expect(renderPage()).rejects.toThrow(
      "Unable to load the oldest pending reservation",
    );
  });
});

describe("admin closure requests", () => {
  it("loads the requester relationship explicitly and renders the pending request", async () => {
    state.closures = [
      {
        id: "test-closure",
        user_id: "test-partner",
        reason: null,
        profiles: { legal_name: "Test Partner", email: "partner@example.test" },
      },
    ];
    const html = renderToStaticMarkup(await renderPage());
    expect(state.calls).toContainEqual({
      method: "select",
      args: [
        "account_closure_requests",
        "id,user_id,reason,requested_at,profiles!account_closure_requests_user_id_fkey(legal_name,email)",
      ],
    });
    expect(html).toContain("Test Partner");
    expect(html).toContain("No reason provided");
    expect(html).toContain('value="test-closure"');
    expect(html).toContain("Decline and restore access");
  });
  it("shows a load failure instead of an empty closure list", async () => {
    state.closureError = true;
    const html = renderToStaticMarkup(await renderPage());
    expect(html).toContain('role="alert"');
    expect(html).toContain("Closure requests could not be loaded");
    expect(html).not.toContain("No pending closure requests.");
  });
  it("shows an empty state only after a successful query", async () => {
    const html = renderToStaticMarkup(await renderPage());
    expect(html).toContain("No pending closure requests.");
  });
});

describe("admin period snapshot", () => {
  it("renders the selected dates, comparison and an empty activation breakdown", async () => {
    const html = renderToStaticMarkup(
      await AdminPage({
        searchParams: Promise.resolve({ from: "2026-09-01", to: "2026-09-30" }),
      }),
    );
    expect(html).toContain(date("2026-09-01"));
    expect(html).toContain(date("2026-08-31"));
    expect(html).toContain("No placements were activated during this period.");
    expect(html).toContain("Live operations");
  });

  it("keeps the live queues accessible when reporting fails", async () => {
    state.reportError = true;
    const html = renderToStaticMarkup(await renderPage());
    expect(html).toContain("The period report could not be loaded");
    expect(html).not.toContain("No placements were activated");
    expect(html).toContain("Pending applications");
  });
});
