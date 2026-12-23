// @vitest-environment node
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { recordingDb, type RecordedQuery } from "./helpers/mcp-session";

// The deposits and offline reinvestment pages read through the shared
// queries in src/lib/queries. These tests pin what the pages render from them.

const state = vi.hoisted(() => ({
  db: null as unknown,
  allocationProps: [] as Record<string, unknown>[],
  authorizationProps: [] as Record<string, unknown>[],
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({
  requireAdmin: async () => ({ id: "admin-1" }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => state.db,
}));
vi.mock("@/components/DepositAllocationForm", () => ({
  DepositAllocationForm: (props: Record<string, unknown>) => {
    state.allocationProps.push(props);
    return <form data-form="allocation" />;
  },
}));
vi.mock("@/components/offline-reinvestment-forms", () => ({
  OfflineAuthorizationForm: (props: Record<string, unknown>) => {
    state.authorizationProps.push(props);
    return <form data-form="authorization" />;
  },
  OfflineCompletionForm: ({ authorizationId }: { authorizationId: string }) => (
    <form data-form="completion" data-id={authorizationId} />
  ),
  OfflineRevocationForm: ({ authorizationId }: { authorizationId: string }) => (
    <form data-form="revocation" data-id={authorizationId} />
  ),
}));

import AdminDepositsPage from "@/app/(admin)/admin/(console)/deposits/page";
import OfflineReinvestmentsPage from "@/app/(admin)/admin/(console)/maturities/offline/page";
import { ugx } from "@/lib/format";

const PARTNER = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";
const CYCLE = "c1000000-0000-4000-8000-000000000001";
const HASH = "ab".repeat(32);

type Answer = { data?: unknown; error?: unknown };
function withTables(
  answers: Record<string, Answer | ((query: RecordedQuery) => Answer)>,
) {
  const recording = recordingDb((query) => {
    if (!("table" in query)) return { data: null, error: null };
    const answer = answers[query.table];
    const result = typeof answer === "function" ? answer(query) : answer;
    return { data: null, error: null, ...result };
  });
  state.db = recording.db;
  return recording.queries;
}
const has = (query: RecordedQuery, method: string, ...args: unknown[]) =>
  query.calls.some(
    (item) =>
      item.method === method &&
      args.every((arg, index) => item.args[index] === arg),
  );

const agreement = {
  id: "agreement-1",
  version: "2026.3",
  title: "Participation Agreement",
  template_markdown: "Agreement text.",
  content_hash: HASH,
  is_legally_approved: true,
  published_at: "2026-10-30T00:00:00+00:00",
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-21T09:00:00Z"));
  state.allocationProps = [];
  state.authorizationProps = [];
});
afterEach(() => vi.useRealTimers());

describe("Admin → Deposits", () => {
  const cycle = {
    id: CYCLE,
    name: "November 2026",
    status: "open",
    opens_at: "2026-11-01T00:00:00+03:00",
    closes_at: "2026-12-01T00:00:00+03:00",
    maturity_date: "2027-03-31",
    capacity_ugx: 100000000,
    projected_return_bps: 2500,
    agreement_versions: agreement,
  };
  const deposits = (cycles: unknown[]) =>
    withTables({
      profiles: (query) =>
        has(query, "maybeSingle")
          ? { data: { investment_limit_ugx: 80000000, kyc_status: "verified" } }
          : {
              data: [
                {
                  id: PARTNER,
                  legal_name: "Jane Doe",
                  email: "jane@example.test",
                  is_test: false,
                },
              ],
            },
      bank_deposits: {
        data: [
          {
            id: "deposit-1",
            bank_reference: "REF-1",
            received_amount_ugx: "3000000",
            received_date: "2026-11-20",
            received_at: null,
            posted_at: "2026-11-20T10:00:00+00:00",
            authorization_method: "signed_document",
            authorized_on: "2026-11-19",
            evidence_reference: "Mailbox: split instruction",
            allocation_count: 1,
            is_test: false,
            investor: { legal_name: "Jane Doe" },
            poster: { legal_name: "Admin One" },
            investment_cycles: { name: "November 2026" },
            bank_receipts: [
              {
                investment_id: "abcdef12-0000-4000-8000-000000000001",
                received_amount_ugx: "3000000",
                allocation_kind: "offline_placement",
                deposit_line: 1,
                investments: { investment_accounts: { name: "School Fees" } },
              },
            ],
          },
        ],
      },
      investment_cycles: { data: cycles },
      investment_accounts: {
        data: [{ id: "account-1", name: "Main Account", is_default: true }],
      },
      investments: (query) =>
        has(query, "eq", "status", "reserved")
          ? {
              data: [
                {
                  id: "reservation-1",
                  principal_ugx: 500000,
                  requested_at: "2026-11-02T08:00:00+00:00",
                  account_id: "account-1",
                  investment_accounts: { name: "Main Account" },
                },
              ],
            }
          : has(query, "eq", "investor_id", PARTNER)
            ? { data: [{ principal_ugx: 500000 }, { principal_ugx: 250000 }] }
            : { data: [{ principal_ugx: 4000000 }] },
    });
  const render = async (search: Record<string, string> = {}) =>
    renderToStaticMarkup(
      await AdminDepositsPage({ searchParams: Promise.resolve(search) }),
    );

  it("lists the partners and the 25 most recent deposits without a review", async () => {
    const queries = deposits([cycle]);
    const html = await render();
    expect(html).toContain("Jane Doe · jane@example.test");
    expect(html).toContain(`REF-1 · ${ugx(3000000)}`);
    expect(html).toContain("by Admin One");
    expect(html).toContain("by signed document");
    expect(html).toContain("School Fees · offline placement · abcdef12");
    expect(queries.map((query) => query.table)).toStrictEqual([
      "profiles",
      "bank_deposits",
    ]);
    expect(queries[0].calls.at(-1)).toStrictEqual({
      method: "limit",
      args: [1000],
    });
    expect(queries[1].calls.slice(-2)).toStrictEqual([
      { method: "order", args: ["posted_at", { ascending: false }] },
      { method: "limit", args: [25] },
    ]);
    expect(state.allocationProps).toStrictEqual([]);
  });

  it("reviews a deposit: the cycle, the room left and the form's hidden values", async () => {
    deposits([cycle]);
    const html = await render({ partner: PARTNER, paid: "2026-11-20" });
    expect(html).toContain("<h3>November 2026</h3>");
    expect(html).toContain("falls in this cycle (open)");
    expect(html).toContain(
      `Partner limit ${ugx(80000000)} · already in this cycle ${ugx(750000)} across all accounts · cycle capacity used ${ugx(4000000)} of ${ugx(100000000)}.`,
    );
    expect(html).toContain("Cycle agreement <strong>2026.3</strong>");
    expect(html).toContain("Agreement text.");
    expect(state.allocationProps).toHaveLength(1);
    const { requestId, ...props } = state.allocationProps[0];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(props).toStrictEqual({
      investorId: PARTNER,
      cycleId: CYCLE,
      agreementHash: HASH,
      receivedDate: "2026-11-20",
      today: "2026-11-21",
      accounts: [{ id: "account-1", name: "Main Account" }],
      reservations: [
        {
          id: "reservation-1",
          accountId: "account-1",
          accountName: "Main Account",
          amount: "500000",
          requested: "2 Nov 2026",
        },
      ],
    });
  });

  it("explains why a deposit cannot be reviewed", async () => {
    deposits([cycle]);
    expect(await render({ partner: PARTNER, paid: "2026-11-22" })).toContain(
      "The payment date cannot be in the future.",
    );
    deposits([]);
    expect(await render({ partner: PARTNER, paid: "2026-11-20" })).toContain(
      "No investment cycle covers this payment date.",
    );
    deposits([cycle, cycle]);
    expect(await render({ partner: PARTNER, paid: "2026-11-20" })).toContain(
      "More than one cycle covers this payment date.",
    );
    deposits([
      {
        ...cycle,
        agreement_versions: { ...agreement, is_legally_approved: false },
      },
    ]);
    expect(await render({ partner: PARTNER, paid: "2026-11-20" })).toContain(
      "This cycle has no approved, published agreement.",
    );
    expect(state.allocationProps).toStrictEqual([]);
  });
});

describe("Admin → Maturities → Offline reinvestment", () => {
  const INVESTMENT = "10000000-0000-4000-8000-000000000001";
  const offline = (actualReturnBps: number | null = 3000) =>
    withTables({
      offline_reinvestment_authorizations: {
        data: ["recorded", "fulfilled", "revoked"].map((status) => ({
          id: `authorization-${status}`,
          status,
          amount_ugx: 169000,
          authorized_on: "2026-10-20",
          method: "signed_document",
          target_maturity_date: "2027-03-31",
          target_return_bps: 2500,
          evidence_reference: "Offline file AUTH-123",
          verification_notes: "Identity and payment records checked",
          fulfilled_investment_id: "investment-9",
          revocation_reason: "Partner withdrew the instruction",
          legacy_partner_identities: { canonical_name: "Old Partner" },
          investment_cycles: { name: "November 2026" },
          agreement_versions: { version: "2026.3" },
          profiles: { legal_name: "Admin One" },
        })),
      },
      investments: {
        data: [
          {
            id: INVESTMENT,
            principal_ugx: 130000,
            maturity_date: "2026-09-30",
            legacy_partner_identities: { canonical_name: "Old Partner" },
            investment_cycles: {
              name: "April 2026",
              actual_return_bps: actualReturnBps,
            },
          },
        ],
      },
      investment_cycles: {
        data: [
          {
            id: CYCLE,
            name: "November 2026",
            opens_at: "2026-11-01T00:00:00+03:00",
            closes_at: "2026-12-01T00:00:00+03:00",
            maturity_date: "2027-03-31",
            projected_return_bps: 2500,
            agreement_versions: agreement,
          },
        ],
      },
    });
  const render = async (search: Record<string, string> = {}) =>
    renderToStaticMarkup(
      await OfflineReinvestmentsPage({ searchParams: Promise.resolve(search) }),
    );

  it("lists the authorizations with the outcome each status shows", async () => {
    const queries = offline();
    const html = await render();
    expect(html).toContain(`Old Partner · ${ugx(169000)}`);
    expect(html).toContain("destination November 2026 · agreement 2026.3");
    expect(html).toContain("via signed document · recorded by Admin One");
    expect(html).toContain("projected return 25%");
    expect(html).toContain("Evidence reference: Offline file AUTH-123");
    expect(html).toContain(
      "Verification notes: Identity and payment records checked",
    );
    expect(html).toContain(
      'data-form="completion" data-id="authorization-recorded"',
    );
    expect(html).toContain(
      'data-form="revocation" data-id="authorization-recorded"',
    );
    expect(html.match(/data-form="completion"/g)).toHaveLength(1);
    expect(html).toContain("Active investment reference: investment-9");
    expect(html).toContain(
      "Revocation reason: Partner withdrew the instruction",
    );
    expect(queries[0].calls.slice(-2)).toStrictEqual([
      { method: "order", args: ["recorded_at", { ascending: false }] },
      { method: "range", args: [0, 24] },
    ]);
    expect(state.authorizationProps).toStrictEqual([]);
  });

  it("offers the authorization form with the terms read from the database", async () => {
    offline();
    const html = await render({ investment: INVESTMENT });
    expect(html).toContain(`full reinvestment ${ugx(169000)}`);
    expect(html).toContain("Destination: <strong>November 2026</strong>");
    expect(html).toContain("Agreement text.");
    expect(state.authorizationProps).toStrictEqual([
      {
        investmentId: INVESTMENT,
        cycleId: CYCLE,
        agreementHash: HASH,
        amount: "169000.00",
        targetMaturityDate: "2027-03-31",
        targetReturnBps: 2500,
      },
    ]);
  });

  it("withholds the form until the source return is recorded and enrollment is open", async () => {
    offline(null);
    expect(await render({ investment: INVESTMENT })).toContain(
      "unavailable until the source actual return is recorded",
    );
    offline();
    vi.setSystemTime(new Date("2026-12-05T09:00:00Z"));
    expect(await render({ investment: INVESTMENT })).toContain(
      "A destination cycle within its enrollment window",
    );
    expect(state.authorizationProps).toStrictEqual([]);
  });
});
