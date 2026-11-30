// Partners can hide finished placements from the dashboard. The preference
// lives in a cookie named for the partner's profile id; the full history
// stays on /investments.
import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DashboardPage from "@/app/(investor)/dashboard/page";
import { setPastInvestmentsHidden } from "@/actions/dashboard-preferences";
import { InvestmentCard } from "@/components/InvestmentCard";
import { PortfolioSummary } from "@/components/PortfolioOverview";
import { requireInvestor } from "@/lib/auth";
import {
  HIDE_PAST_INVESTMENTS_MAX_AGE,
  hidePastInvestmentsCookie,
} from "@/lib/dashboard-preferences";
import { createClient } from "@/lib/supabase/server";

const cookieJar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  set: vi.fn(),
  delete: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ requireInvestor: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/actions/investments", () => ({
  renameInvestment: vi.fn(),
  renameInvestmentForm: vi.fn(),
}));
vi.mock("@/components/DepositSlips", () => ({ DepositSlips: () => null }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      cookieJar.values.has(name)
        ? { name, value: cookieJar.values.get(name) }
        : undefined,
    set: cookieJar.set,
    delete: cookieJar.delete,
  }),
}));

type Profile = Awaited<ReturnType<typeof requireInvestor>>;
type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

const profile = {
  id: "investor-1",
  role: "investor",
  access_status: "active",
  legal_name: "Test Partner",
  kyc_status: "verified",
  is_test: false,
} as unknown as Profile;

const base = {
  account_id: "account-1",
  principal_ugx: 100000,
  payout_basis: "projected",
  maturity_date: "2026-07-15T12:00:00.000Z",
  requested_at: "2026-02-02T09:00:00.000Z",
  record_origin: "portal",
  offline_settlement_id: null,
  investment_cycles: { name: "Cycle One", opens_at: "2026-01-05T06:00:00.000Z" },
  investment_receipts: null,
  maturity_instructions: null,
};

const placements = [
  { ...base, id: "reserved", status: "reserved" },
  { ...base, id: "active", status: "active" },
  { ...base, id: "awaiting-choice", status: "matured" },
  {
    ...base,
    id: "reinvesting",
    status: "matured",
    maturity_instructions: { status: "requested", choice: "reinvest_all", investment_cycles: null },
  },
  {
    // Revised payout awaiting the partner's confirmation.
    ...base,
    id: "confirming",
    status: "matured",
    maturity_instructions: { status: "processing", choice: "withdraw_all", investment_cycles: null },
  },
  {
    ...base,
    id: "reinvested",
    status: "matured",
    maturity_instructions: { status: "fulfilled", choice: "reinvest_all", investment_cycles: null },
  },
  { ...base, id: "paid", status: "matured", payout_basis: "reported_paid" },
  { ...base, id: "settled-offline", status: "matured", offline_settlement_id: "settle-1" },
  { ...base, id: "rejected", status: "rejected" },
  { ...base, id: "expired", status: "expired" },
];
const CURRENT = ["reserved", "active", "awaiting-choice", "reinvesting", "confirming"];
const COOKIE = hidePastInvestmentsCookie("investor-1");

function query(data: unknown) {
  const builder: Record<string, unknown> = { data };
  for (const method of ["select", "eq", "in", "neq", "lte", "gt", "order"])
    builder[method] = () => builder;
  builder.maybeSingle = () => Promise.resolve({ data });
  return builder;
}

function mockInvestments(investments: unknown[]) {
  const tables: Record<string, unknown> = {
    investment_accounts: [
      { id: "account-1", name: "Main Account", is_default: true, archived_at: null },
    ],
    investments,
    investment_cycles: null,
    next_of_kin: { id: "kin-1" },
  };
  vi.mocked(createClient).mockResolvedValue({
    from: (table: string) => query(tables[table] ?? null),
  } as unknown as SupabaseClient);
}

function walk(node: ReactNode): ReactElement[] {
  const out: ReactElement[] = [];
  const visit = (current: ReactNode): void => {
    if (Array.isArray(current)) return current.forEach(visit);
    if (current && typeof current === "object" && "props" in current) {
      const element = current as ReactElement;
      out.push(element);
      visit((element.props as { children?: ReactNode }).children ?? null);
    }
  };
  visit(node);
  return out;
}

function text(node: ReactNode): string {
  const parts: string[] = [];
  const visit = (current: ReactNode): void => {
    if (typeof current === "string" || typeof current === "number")
      return void parts.push(String(current));
    if (Array.isArray(current)) return current.forEach(visit);
    if (current && typeof current === "object" && "props" in current)
      visit((current as { props: { children?: ReactNode } }).props.children ?? null);
  };
  visit(node);
  return parts.join(" ").replace(/\s+/g, " ");
}

function listedIds(elements: ReactElement[]) {
  return elements
    .filter((element) => element.type === InvestmentCard)
    .map((element) => (element.props as { item: { investmentId: string } }).item.investmentId);
}

function toggleValue(elements: ReactElement[]) {
  const form = elements.find(
    (element) => element.type === "form" &&
      (element.props as { action?: unknown }).action === setPastInvestmentsHidden,
  );
  if (!form) return undefined;
  const input = walk((form.props as { children: ReactNode }).children).find(
    (element) => element.type === "input",
  );
  return (input?.props as { value?: string } | undefined)?.value;
}

beforeEach(() => {
  vi.clearAllMocks();
  cookieJar.values.clear();
  vi.mocked(requireInvestor).mockResolvedValue(profile);
});

describe("hiding past investments on the dashboard", () => {
  it("lists every placement and offers to hide past ones by default", async () => {
    mockInvestments(placements);
    const tree = await DashboardPage();
    const elements = walk(tree);
    expect(listedIds(elements)).toEqual(placements.map((item) => item.id));
    expect(toggleValue(elements)).toBe("true");
    expect(text(tree)).toContain("Hide past investments");
    expect(text(tree)).toContain("Your active and past investments");
  });

  it("leaves out finished placements once the partner hides them", async () => {
    cookieJar.values.set(COOKIE, "1");
    mockInvestments(placements);
    const tree = await DashboardPage();
    const elements = walk(tree);
    expect(listedIds(elements)).toEqual(CURRENT);
    // Placements needing a maturity decision keep their action link.
    const confirming = elements
      .filter((element) => element.type === InvestmentCard)
      .map((element) => (element.props as { item: { investmentId: string; detailAction: boolean } }).item)
      .find((item) => item.investmentId === "confirming");
    expect(confirming?.detailAction).toBe(true);
    expect(toggleValue(elements)).toBe("false");
    const copy = text(tree);
    expect(copy).toContain("Show past investments");
    expect(copy).toContain("Your active investments");
    expect(copy).toContain("5 past investments are hidden.");
    // Totals are unaffected by the display preference.
    const summary = elements.find((element) => element.type === PortfolioSummary);
    expect(summary?.props).toMatchObject({ activeCount: 2, maturedCount: 6 });
  });

  it("ignores a preference saved by another partner on the same browser", async () => {
    cookieJar.values.set(hidePastInvestmentsCookie("someone-else"), "1");
    mockInvestments(placements);
    expect(listedIds(walk(await DashboardPage()))).toEqual(
      placements.map((item) => item.id),
    );
  });

  it("keeps each partner's choice when another partner on the browser toggles", async () => {
    cookieJar.values.set(COOKIE, "1");
    cookieJar.values.set(hidePastInvestmentsCookie("someone-else"), "1");
    mockInvestments(placements);
    expect(listedIds(walk(await DashboardPage()))).toEqual(CURRENT);
  });

  it("explains an empty list when every placement is past", async () => {
    cookieJar.values.set(COOKIE, "1");
    mockInvestments(placements.filter((item) => !CURRENT.includes(item.id)));
    const tree = await DashboardPage();
    expect(listedIds(walk(tree))).toEqual([]);
    const copy = text(tree);
    expect(copy).toContain("You have no active investments right now.");
    expect(copy).not.toContain("Your placements will appear here once recorded.");
  });

  it("offers no toggle when nothing is past", async () => {
    mockInvestments(placements.filter((item) => CURRENT.includes(item.id)));
    expect(toggleValue(walk(await DashboardPage()))).toBeUndefined();
  });

  it("keeps the show toggle while hiding even with nothing past", async () => {
    cookieJar.values.set(COOKIE, "1");
    mockInvestments([]);
    const tree = await DashboardPage();
    expect(toggleValue(walk(tree))).toBe("false");
    expect(text(tree)).toContain("Your placements will appear here once recorded.");
  });
});

describe("setPastInvestmentsHidden", () => {
  function form(hide: string) {
    const data = new FormData();
    data.set("hide", hide);
    return data;
  }

  it("remembers the choice for the signed-in partner only", async () => {
    await setPastInvestmentsHidden(form("true"));
    expect(cookieJar.set).toHaveBeenCalledWith(
      COOKIE,
      "1",
      expect.objectContaining({
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        maxAge: HIDE_PAST_INVESTMENTS_MAX_AGE,
      }),
    );
    expect(cookieJar.delete).not.toHaveBeenCalled();
  });

  it("clears the preference when the partner shows past investments again", async () => {
    await setPastInvestmentsHidden(form("false"));
    expect(cookieJar.delete).toHaveBeenCalledWith(COOKIE);
    expect(cookieJar.set).not.toHaveBeenCalled();
  });
});
