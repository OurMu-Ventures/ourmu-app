import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", () => ({
  audit: vi.fn(),
  requestId: vi.fn(),
  toBytea: (value: Buffer) => `\\x${value.toString("hex")}`,
  publicError: (_: unknown, fallback: string) => fallback,
}));
vi.mock("@/lib/env", () => ({
  getServerEnv: () => ({
    IDENTITY_MASTER_KEY_BASE64: Buffer.alloc(32, 7).toString("base64"),
  }),
  getMcpEnv: () => ({
    enabled: true,
    adminGrantMaxAgeDays: 30,
    trustedRedirectHosts: [],
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/mcp/store", () => ({
  listGrants: vi.fn(),
  revokeGrants: vi.fn(),
}));

import { adminPayoutDestinationInput } from "@/lib/commands/admin-payout";
import {
  maturityChoiceInput,
  maturityConfirmInput,
  maturityFulfillmentInput,
  maturityProcessingInput,
  maturityReopenInput,
} from "@/lib/commands/maturity";
import type { CommandResult } from "@/lib/commands/result";
import { audit, toBytea } from "@/lib/db";
import { encodeCursor } from "@/lib/mcp/pagination";
import { toolNamed } from "@/lib/mcp/tools/registry";
import { encryptPayoutReference } from "@/lib/security/crypto";

import {
  ADMIN_ID,
  CLIENT_ID,
  filtersOf,
  PARTNER_ID,
  recordingDb,
  testContext,
  type RecordedQuery,
} from "./helpers/mcp-session";

const INSTRUCTION = "10000000-0000-4000-8000-000000000001";
const INVESTMENT = "20000000-0000-4000-8000-000000000002";
const DESTINATION = "30000000-0000-4000-8000-000000000003";
const CYCLE = "40000000-0000-4000-8000-000000000004";
const AGREEMENT = "50000000-0000-4000-8000-000000000005";

const call = (name: string) => ({
  requestId: "f0000000-0000-4000-8000-0000000000ff",
  tool: name,
  confirmed: false,
  linkRequestId: () => {},
});

function run<T = Record<string, unknown>>(
  name: string,
  ctx: unknown,
  input: Record<string, unknown>,
) {
  const tool = toolNamed(name)!;
  return tool.handler(
    ctx as never,
    tool.meta.inputSchema.parse(input) as Record<string, unknown>,
    call(name),
  ) as Promise<CommandResult<T>>;
}

function selectOf(query: RecordedQuery) {
  return String(
    query.calls.find((item) => item.method === "select")?.args[0] ?? "",
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("maturity tools use the commands' own input schemas", () => {
  it.each([
    ["partner_submit_maturity_choice", maturityChoiceInput],
    ["partner_confirm_maturity_amounts", maturityConfirmInput],
    ["admin_save_maturity_payout_destination", adminPayoutDestinationInput],
    ["admin_begin_maturity_processing", maturityProcessingInput],
    ["admin_reopen_maturity_instruction", maturityReopenInput],
  ] as const)("%s", (name, schema) => {
    expect(toolNamed(name)!.meta.inputSchema).toBe(schema);
  });

  it("admin_fulfill_maturity_instruction renames only the typed phrase", () => {
    const shape = toolNamed("admin_fulfill_maturity_instruction")!.meta
      .inputSchema.shape;
    const { confirmation, ...rest } = maturityFulfillmentInput.shape;
    expect(shape.typedConfirmation).toBe(confirmation);
    for (const [name, field] of Object.entries(rest)) {
      expect(shape[name], name).toBe(field);
    }
    expect(shape).not.toHaveProperty("confirmation");
  });

  it("the choice schema asks for the displayed rate exactly when the basis is actual", () => {
    const base = {
      investmentId: INVESTMENT,
      choice: "withdraw_all",
      destinationConfirmed: "yes",
      payoutDestinationId: DESTINATION,
    };
    const parse = (extra: Record<string, unknown>) =>
      maturityChoiceInput.safeParse({ ...base, ...extra }).success;
    expect(parse({ expectedReturnBasis: "projected" })).toBe(true);
    expect(
      parse({ expectedReturnBasis: "actual", expectedActualReturnBps: 2735 }),
    ).toBe(true);
    expect(parse({ expectedReturnBasis: "actual" })).toBe(false);
    expect(
      parse({
        expectedReturnBasis: "projected",
        expectedActualReturnBps: 2735,
      }),
    ).toBe(false);
    expect(parse({})).toBe(false);
    // The form's own rule still applies.
    expect(
      parse({
        choice: "withdraw_roi_reinvest_principal",
        expectedReturnBasis: "projected",
        requestedWithdrawalUgx: "1.234",
      }),
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Partner
// ---------------------------------------------------------------------------

type PartnerState = {
  investment: Record<string, unknown> | null;
  instruction: Record<string, unknown> | null;
  revision: Record<string, unknown> | null;
  destinations: Record<string, unknown>[];
  openCycle: Record<string, unknown> | null;
  version: Record<string, unknown> | null;
};

function partnerState(overrides: Partial<PartnerState> = {}): PartnerState {
  return {
    investment: {
      id: INVESTMENT,
      status: "matured",
      record_origin: "portal",
      import_batch_id: null,
      payout_basis: "projected",
      offline_settlement_id: null,
      principal_ugx: 1_000_000,
      projected_return_bps: 3000,
      projected_return_ugx: 300_000,
      projected_value_ugx: 1_300_000,
      reported_return_ugx: null,
      reported_payout_ugx: null,
      maturity_date: "2026-10-31",
      investment_cycles: {
        name: "May 2026",
        actual_return_bps: 3000,
        legacy_settlement: false,
      },
    },
    instruction: null,
    revision: null,
    destinations: [
      {
        id: DESTINATION,
        channel: "bank",
        provider_label: "Example Bank",
        account_name: "Test Partner",
        account_last_four: "6789",
      },
    ],
    openCycle: {
      id: CYCLE,
      name: "November 2026",
      maturity_date: "2027-04-30",
      agreement_version_id: AGREEMENT,
      agreement_versions: { title: "Participation agreement 2026" },
    },
    version: {
      id: AGREEMENT,
      version: "2026.2",
      title: "Participation agreement 2026",
      content_hash: "a".repeat(64),
    },
    ...overrides,
  };
}

function partnerDb(state: PartnerState) {
  return recordingDb((query) => {
    if ("rpc" in query) return { data: INSTRUCTION, error: null };
    switch (query.table) {
      case "investments":
        return { data: state.investment, error: null };
      case "maturity_instructions":
        return {
          data:
            state.instruction || state.revision
              ? { ...state.instruction, ...state.revision }
              : null,
          error: null,
        };
      case "payout_destinations":
        return { data: state.destinations, error: null };
      case "investment_cycles":
        return { data: state.openCycle, error: null };
      case "agreement_versions":
        return { data: state.version, error: null };
      default:
        return { data: null, error: null };
    }
  });
}

const reinvestAll = {
  investmentId: INVESTMENT,
  choice: "reinvest_all",
  targetCycleId: CYCLE,
  expectedAgreementVersionId: AGREEMENT,
  agreementAccepted: "yes",
  expectedReturnBasis: "actual",
  expectedActualReturnBps: 3000,
};

describe("partner_submit_maturity_choice", () => {
  const tool = () => toolNamed("partner_submit_maturity_choice")!;
  const preview = (state: PartnerState, input: Record<string, unknown>) => {
    const { db } = partnerDb(state);
    return tool().preview!(
      testContext("partner", { db }),
      maturityChoiceInput.parse(input) as Record<string, unknown>,
    );
  };

  it("needs a code exactly when the choice reinvests", () => {
    expect(tool().meta.critical).toBe(true);
    expect(tool().isCritical!({ choice: "withdraw_all" })).toBe(false);
    expect(tool().isCritical!({ choice: "reinvest_all" })).toBe(true);
    expect(
      tool().isCritical!({ choice: "withdraw_roi_reinvest_principal" }),
    ).toBe(true);
  });

  it("states the amounts, the cycle, the exact agreement and the choice it replaces", async () => {
    const result = await preview(
      partnerState({
        instruction: {
          id: INSTRUCTION,
          status: "requested",
          choice: "withdraw_all",
          projected_payout_ugx: 1_300_000,
          projected_reinvest_ugx: 0,
        },
      }),
      {
        ...reinvestAll,
        choice: "withdraw_roi_reinvest_principal",
        requestedWithdrawalUgx: "300000",
        payoutDestinationId: DESTINATION,
        destinationConfirmed: "yes",
      },
    );
    if (!result.ok) throw new Error(result.message);
    const { summary } = result.data;
    expect(summary).toContain("Test Partner's name");
    expect(summary).toContain("May 2026 cycle");
    expect(summary).toContain("B. Paka Paka payout");
    expect(summary).toContain("Payout: UGX 300,000.00 to Bank · Example Bank");
    expect(summary).toContain("•••• 6789");
    expect(summary).toContain(
      "Reinvestment: UGX 1,000,000.00 into November 2026 cycle, maturing 2027-04-30",
    );
    expect(summary).toContain(
      `"Participation agreement 2026" (version 2026.2, content hash ${"a".repeat(64)})`,
    );
    expect(summary).toContain(
      "It replaces the choice recorded now: A. Bijjodolo payout (payout UGX 1,300,000.00, reinvestment UGX 0.00)",
    );
    expect(result.data.revision).toMatch(/^[0-9a-f]{64}$/);
  });

  it("never puts a new account number in the summary", async () => {
    const result = await preview(partnerState({ destinations: [] }), {
      ...reinvestAll,
      choice: "withdraw_roi_reinvest_principal",
      requestedWithdrawalUgx: "300000",
      channel: "mobile_money",
      providerLabel: "MTN",
      accountName: "Test Partner",
      accountReference: "0772123456",
      destinationConfirmed: "yes",
    });
    if (!result.ok) throw new Error(result.message);
    expect(result.data.summary).toContain("account ending 3456");
    expect(result.data.summary).not.toContain("0772123456");
    expect(result.data.revision).not.toContain("0772123456");
  });

  it("changes revision with every revision of the choice, the agreement text and the return", async () => {
    const revisionOf = async (state: PartnerState) => {
      const result = await preview(state, reinvestAll);
      if (!result.ok) throw new Error(result.message);
      return result.data.revision;
    };
    const recorded = {
      id: INSTRUCTION,
      status: "requested",
      choice: "reinvest_all",
      revision_count: 0,
      updated_at: "2026-11-01T08:00:00Z",
    };
    const first = await revisionOf(partnerState());
    expect(await revisionOf(partnerState())).toBe(first);
    // Once the choice is recorded, the same arguments need a new code…
    const afterFirst = await revisionOf(partnerState({ revision: recorded }));
    expect(afterFirst).not.toBe(first);
    // …and again after each further revision.
    expect(
      await revisionOf(
        partnerState({
          revision: {
            ...recorded,
            revision_count: 1,
            updated_at: "2026-11-02T08:00:00Z",
          },
        }),
      ),
    ).not.toBe(afterFirst);
    const changedText = partnerState();
    changedText.version!.content_hash = "b".repeat(64);
    expect(await revisionOf(changedText)).not.toBe(first);
  });

  it("does not issue a confirmation code for a projected reinvestment", async () => {
    const state = partnerState();
    const cycle = state.investment!.investment_cycles as { actual_return_bps: number | null };
    cycle.actual_return_bps = null;
    expect(await preview(state, {
      ...reinvestAll, expectedReturnBasis: "projected", expectedActualReturnBps: undefined,
    })).toMatchObject({ ok: false, code: "actual_return_pending" });
  });

  it("refuses, before any code is sent, terms that are not the ones on offer now", async () => {
    const otherCycle = "40000000-0000-4000-8000-0000000000ff";
    expect(
      await preview(partnerState(), {
        ...reinvestAll,
        targetCycleId: otherCycle,
      }),
    ).toMatchObject({ ok: false, code: "maturity_terms_changed" });
    expect(
      await preview(partnerState({ openCycle: null }), reinvestAll),
    ).toMatchObject({ ok: false, code: "reinvestment_unavailable" });
    expect(
      await preview(partnerState({ version: null }), reinvestAll),
    ).toMatchObject({ ok: false, code: "agreement_unavailable" });
    expect(
      await preview(partnerState(), { ...reinvestAll, agreementAccepted: "" }),
    ).toMatchObject({ ok: false, code: "agreement_not_accepted" });
    expect(
      await preview(partnerState(), {
        ...reinvestAll,
        expectedReturnBasis: "actual",
        expectedActualReturnBps: 2735,
      }),
    ).toMatchObject({ ok: false, code: "maturity_amounts_changed" });
    expect(
      await preview(partnerState({ investment: null }), reinvestAll),
    ).toMatchObject({ ok: false, code: "investment_not_matured" });
  });

  it("refuses a saved destination that is not among the caller's own", async () => {
    expect(
      await preview(partnerState(), {
        ...reinvestAll,
        choice: "withdraw_roi_reinvest_principal",
        requestedWithdrawalUgx: "300000",
        payoutDestinationId: "30000000-0000-4000-8000-0000000000ff",
        destinationConfirmed: "yes",
      }),
    ).toMatchObject({ ok: false, code: "destination_unavailable" });
  });

  it("applies the form's withdrawal rule before any code is sent", async () => {
    expect(
      await preview(partnerState(), {
        ...reinvestAll,
        choice: "withdraw_roi_reinvest_principal",
        requestedWithdrawalUgx: "1300000",
        payoutDestinationId: DESTINATION,
        destinationConfirmed: "yes",
      }),
    ).toMatchObject({
      ok: false,
      code: "withdrawal_amount_invalid",
      message:
        "Choose Bijjodolo to withdraw everything, or enter a smaller amount.",
    });
  });

  it("passes the confirmed absence of a prior choice to the guarded command", async () => {
    const { db, rpcs } = partnerDb(partnerState());
    const reviewed = await preview(partnerState(), reinvestAll);
    if (!reviewed.ok) throw new Error(reviewed.message);
    const result = await tool().handler(
      testContext("partner", { db, requestIds: ["call-request"] }),
      maturityChoiceInput.parse(reinvestAll),
      {
        ...call(tool().meta.name),
        confirmed: true,
        confirmedState: reviewed.data.expectedState,
      },
    );
    expect(result).toMatchObject({
      ok: true,
      data: { instructionId: INSTRUCTION },
    });
    expect(rpcs[0]).toMatchObject({
      rpc: "submit_confirmed_maturity_instruction",
      args: {
        p_expected_instruction: {
          id: null,
          revision_count: null,
          updated_at: null,
        },
        p_investor_id: PARTNER_ID,
        p_request_id: "call-request",
        p_user_agent: "mcp/Test Agent test-client/1.0",
      },
    });
  });
});

describe("partner_confirm_maturity_amounts", () => {
  it("confirming is not gated by a code and acts only for the caller", async () => {
    const tool = toolNamed("partner_confirm_maturity_amounts")!;
    expect(tool.meta.critical).toBe(false);
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    await run(tool.meta.name, testContext("partner", { db }), {
      instructionId: INSTRUCTION,
    });
    expect(rpcs[0].args).toMatchObject({
      p_investor_id: PARTNER_ID,
      p_instruction_id: INSTRUCTION,
    });
  });
});

// ---------------------------------------------------------------------------
// Administrator
// ---------------------------------------------------------------------------

const ACCOUNT_NUMBER = "0011223344556";

function adminRow(overrides: Record<string, unknown> = {}) {
  const envelope = encryptPayoutReference(ACCOUNT_NUMBER);
  return {
    id: INSTRUCTION,
    status: "processing",
    choice: "withdraw_all",
    requested_withdrawal_ugx: null,
    amount_basis: "projected",
    basis_actual_return_bps: null,
    projected_payout_ugx: 1_300_000,
    projected_reinvest_ugx: 0,
    created_at: "2026-11-01T08:00:00Z",
    revision_count: 1,
    needs_resolution: false,
    proposed_actual_roi_ugx: null,
    confirmed_actual_roi_ugx: null,
    payout_destination_id: DESTINATION,
    destination_verified_at: null,
    target_cycle_id: null,
    agreement_accepted: false,
    acceptance_captured_at: null,
    standing_authorization_id: null,
    acceptance_user_agent: null,
    resolution_notes: null,
    fulfilled_at: null,
    actual_roi_ugx: null,
    actual_payout_ugx: null,
    actual_reinvest_ugx: null,
    payout_reference: null,
    profiles: { legal_name: "Test Partner", email: "partner@example.com" },
    investments: {
      investment_accounts: { name: "Main Account" },
      principal_ugx: 1_000_000,
      projected_return_ugx: 300_000,
      maturity_date: "2026-10-31",
      payout_basis: "projected",
      source_cycle: {
        name: "May 2026",
        actual_return_bps: 3000,
        legacy_settlement: false,
      },
    },
    investment_cycles: null,
    payout_destinations: {
      channel: "bank",
      provider_label: "Example Bank",
      account_name: "Test Partner",
      account_last_four: envelope.lastFour,
      account_ref_ciphertext: toBytea(envelope.ciphertext),
      account_ref_iv: toBytea(envelope.iv),
      account_ref_auth_tag: toBytea(envelope.authTag),
      key_version: envelope.keyVersion,
    },
    ...overrides,
  };
}

function adminDb(rows: Record<string, unknown>[], audits: unknown[] = []) {
  return recordingDb((query) => {
    if ("rpc" in query) return { data: null, error: null };
    if (query.table === "audit_events") return { data: audits, error: null };
    const single = query.calls.some((item) => item.method === "maybeSingle");
    return single
      ? { data: rows[0] ?? null, error: null }
      : { data: rows, count: 40, error: null };
  });
}

describe("admin_list_maturity_instructions", () => {
  it("lists what the page shows, with the account number masked", async () => {
    const { db, queries } = adminDb([adminRow()]);
    const result = await run<{
      total: number;
      items: Record<string, unknown>[];
      next_cursor: string | null;
    }>("admin_list_maturity_instructions", testContext("admin", { db }), {});
    if (!result.ok) throw new Error(result.message);
    expect(result.data.total).toBe(40);
    expect(result.data.next_cursor).toBeNull();
    expect(result.data.items[0]).toMatchObject({
      id: INSTRUCTION,
      badge: "Processing",
      partner_name: "Test Partner",
      choice_label: "A. Bijjodolo payout",
      payout_ugx: 1_300_000,
      source_cycle: { actual_return_bps: 3000, actual_roi_ugx: 300_000 },
      payout_destination: {
        channel: "bank",
        provider_label: "Example Bank",
        account_name: "Test Partner",
        account_last_four: "4556",
        verified_at: null,
      },
      available_actions: ["reveal_payout_destination", "fulfill"],
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(ACCOUNT_NUMBER);
    expect(text).not.toContain("account_ref_");
    expect(text).not.toContain("\\\\x");
    // The page shows the partner's name, not their email.
    expect(text).not.toContain("partner@example.com");

    // The page's own query: pending withdrawals, oldest first.
    const calls = queries[0].calls.map((item) => [item.method, ...item.args]);
    expect(selectOf(queries[0])).not.toMatch(/^\*/);
    expect(calls).toContainEqual(["in", "status", ["requested", "processing"]]);
    expect(calls).toContainEqual([
      "neq",
      "investments.payout_basis",
      "reported_paid",
    ]);
    expect(calls).toContainEqual(["gt", "projected_payout_ugx", 0]);
    expect(calls).toContainEqual(["range", 0, 25]);
  });

  it("pages with a cursor and refuses one it did not issue", async () => {
    const rows = [
      adminRow({ id: "a" }),
      adminRow({ id: "b" }),
      adminRow({ id: "c" }),
    ];
    const first = adminDb(rows);
    const page = await run<{ items: unknown[]; next_cursor: string | null }>(
      "admin_list_maturity_instructions",
      testContext("admin", { db: first.db }),
      { tab: "history", limit: 2 },
    );
    if (!page.ok) throw new Error(page.message);
    expect(page.data.items).toHaveLength(2);
    expect(page.data.next_cursor).toBe(encodeCursor({ offset: 2 }));
    const historyCalls = first.queries[0].calls.map((item) => [
      item.method,
      ...item.args,
    ]);
    expect(historyCalls).toContainEqual([
      "or",
      "status.eq.fulfilled,paid_investment.not.is.null",
    ]);
    expect(historyCalls).toContainEqual(["range", 0, 2]);

    const second = adminDb(rows.slice(2));
    await run(
      "admin_list_maturity_instructions",
      testContext("admin", { db: second.db }),
      { tab: "history", limit: 2, cursor: page.data.next_cursor! },
    );
    expect(
      second.queries[0].calls.map((item) => [item.method, ...item.args]),
    ).toContainEqual(["range", 2, 4]);

    const bad = adminDb(rows);
    expect(
      await run(
        "admin_list_maturity_instructions",
        testContext("admin", { db: bad.db }),
        { cursor: "not-a-cursor" },
      ),
    ).toMatchObject({ ok: false, code: "invalid_cursor" });
    expect(bad.queries).toHaveLength(0);
  });

  it("shows why a held instruction is held, from its audit event's reason only", async () => {
    const { db } = adminDb(
      [adminRow({ needs_resolution: true })],
      [
        {
          entity_id: INSTRUCTION,
          metadata: { reason: "destination cycle is not open", secret: "x" },
          created_at: "2026-11-02T08:00:00Z",
        },
      ],
    );
    const result = await run<{ items: Record<string, unknown>[] }>(
      "admin_list_maturity_instructions",
      testContext("admin", { db }),
      {},
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.data.items[0]).toMatchObject({
      badge: "Needs resolution",
      held_reason: "destination cycle is not open",
      available_actions: ["reveal_payout_destination", "reopen"],
    });
    expect(JSON.stringify(result)).not.toContain("secret");
  });

  it("lets an administrator take over a Dobolo that could not activate by itself", async () => {
    const { db } = adminDb(
      [
        adminRow({
          status: "requested",
          choice: "reinvest_all",
          needs_resolution: true,
          projected_payout_ugx: 0,
          projected_reinvest_ugx: 1_300_000,
          payout_destination_id: null,
          payout_destinations: null,
        }),
      ],
      [
        {
          entity_id: INSTRUCTION,
          metadata: { reason: "destination capacity exceeded" },
          created_at: "2026-11-02T08:00:00Z",
        },
      ],
    );
    const result = await run<{ items: Record<string, unknown>[] }>(
      "admin_list_maturity_instructions",
      testContext("admin", { db }),
      { tab: "reinvestments" },
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.data.items[0]).toMatchObject({
      badge: "Needs resolution",
      held_reason: "destination capacity exceeded",
      available_actions: ["begin_processing"],
    });
  });

  it("offers nothing for an investment that was reported paid", async () => {
    const row = adminRow({ status: "requested" });
    (row.investments as Record<string, unknown>).payout_basis = "reported_paid";
    const { db } = adminDb([row]);
    const result = await run<{ items: Record<string, unknown>[] }>(
      "admin_list_maturity_instructions",
      testContext("admin", { db }),
      { tab: "history" },
    );
    if (!result.ok) throw new Error(result.message);
    expect(result.data.items[0]).toMatchObject({
      badge: "Reported paid",
      already_paid: true,
      payout_destination: null,
      available_actions: [],
    });
  });
});

describe("admin_preview_maturity_fulfillment", () => {
  it("says completion when the amounts are the ones the partner accepted", async () => {
    const { db } = adminDb([adminRow()]);
    const result = await run(
      "admin_preview_maturity_fulfillment",
      testContext("admin", { db }),
      { instructionId: INSTRUCTION },
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        instruction: { id: INSTRUCTION },
        fulfillment: {
          available: true,
          actual_return: { kind: "cycle", actual_roi_ugx: 300_000 },
          payout_ugx: 1_300_000,
          reinvest_ugx: 0,
          needs_payout_reference: true,
          needs_destination_verified: true,
          pass_to_fulfill: {
            instructionId: INSTRUCTION,
            actualRoiUgx: "300000",
            intent: "complete",
          },
        },
      },
    });
    expect(JSON.stringify(result)).not.toContain(ACCOUNT_NUMBER);
  });

  it("says proposal when the recorded return differs from what the partner accepted", async () => {
    const row = adminRow();
    (
      (row.investments as Record<string, unknown>).source_cycle as Record<
        string,
        unknown
      >
    ).actual_return_bps = 2500;
    const { db } = adminDb([row]);
    expect(
      await run(
        "admin_preview_maturity_fulfillment",
        testContext("admin", { db }),
        {
          instructionId: INSTRUCTION,
        },
      ),
    ).toMatchObject({
      ok: true,
      data: {
        fulfillment: {
          payout_ugx: 1_250_000,
          pass_to_fulfill: { actualRoiUgx: "250000", intent: "propose" },
        },
      },
    });
  });

  it("explains why an instruction cannot be fulfilled yet", async () => {
    const { db } = adminDb([adminRow({ status: "requested" })]);
    expect(
      await run(
        "admin_preview_maturity_fulfillment",
        testContext("admin", { db }),
        {
          instructionId: INSTRUCTION,
        },
      ),
    ).toMatchObject({
      ok: true,
      data: {
        instruction: {
          available_actions: expect.arrayContaining(["begin_processing"]),
        },
        fulfillment: {
          available: false,
          reason: "Begin processing first (admin_begin_maturity_processing).",
        },
      },
    });
    const none = adminDb([]);
    expect(
      await run(
        "admin_preview_maturity_fulfillment",
        testContext("admin", { db: none.db }),
        { instructionId: INSTRUCTION },
      ),
    ).toMatchObject({ ok: false, code: "instruction_not_found" });
  });

  it("asks for the amount on a legacy per-investment settlement cycle", async () => {
    const row = adminRow();
    (row.investments as Record<string, unknown>).source_cycle = {
      name: "Legacy",
      actual_return_bps: null,
      legacy_settlement: true,
    };
    const { db } = adminDb([row]);
    expect(
      await run(
        "admin_preview_maturity_fulfillment",
        testContext("admin", { db }),
        {
          instructionId: INSTRUCTION,
        },
      ),
    ).toMatchObject({
      ok: true,
      data: { fulfillment: { available: true, needs: "actualRoiUgx" } },
    });
    const again = adminDb([row]);
    expect(
      await run(
        "admin_preview_maturity_fulfillment",
        testContext("admin", { db: again.db }),
        { instructionId: INSTRUCTION, actualRoiUgx: "300000" },
      ),
    ).toMatchObject({
      ok: true,
      data: {
        fulfillment: {
          actual_return: { kind: "legacy", actual_roi_ugx: 300_000 },
          pass_to_fulfill: { actualRoiUgx: "300000", intent: "complete" },
        },
      },
    });
  });
});

describe("admin_reveal_payout_destination", () => {
  const tool = () => toolNamed("admin_reveal_payout_destination")!;

  it("is a counted write whose result is never kept in the call log", () => {
    expect(tool().meta.kind).toBe("write");
    expect(tool().sensitiveResult).toBe(true);
  });

  it("decrypts one instruction's destination and leaves an audit event without the number", async () => {
    const { db, queries } = adminDb([adminRow()]);
    const result = await run(
      tool().meta.name,
      testContext("admin", { db, requestIds: ["call-request"] }),
      { instructionId: INSTRUCTION },
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        instruction_id: INSTRUCTION,
        channel: "bank",
        provider_label: "Example Bank",
        account_name: "Test Partner",
        account_reference: ACCOUNT_NUMBER,
        account_last_four: "4556",
      },
    });
    expect(filtersOf(queries[0])).toStrictEqual([["eq", "id", INSTRUCTION]]);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith({
      actorId: ADMIN_ID,
      action: "maturity_instruction.payout_destination_revealed",
      entityType: "maturity_instruction",
      entityId: INSTRUCTION,
      requestId: "call-request",
      metadata: { channel: "mcp", client_id: CLIENT_ID },
    });
    expect(JSON.stringify(vi.mocked(audit).mock.calls)).not.toContain(
      ACCOUNT_NUMBER,
    );
  });

  it("follows the page's rule: nothing for a reported-paid investment, nothing without a destination", async () => {
    const paid = adminRow();
    (paid.investments as Record<string, unknown>).payout_basis =
      "reported_paid";
    for (const row of [paid, adminRow({ payout_destinations: null })]) {
      const { db } = adminDb([row]);
      const result = await run(tool().meta.name, testContext("admin", { db }), {
        instructionId: INSTRUCTION,
      });
      expect(result).toMatchObject({
        ok: false,
        code: "payout_destination_unavailable",
      });
      expect(JSON.stringify(result)).not.toContain(ACCOUNT_NUMBER);
    }
    expect(audit).not.toHaveBeenCalled();
  });

  it("reveals nothing when the audit event cannot be written", async () => {
    vi.mocked(audit).mockRejectedValueOnce(new Error("Audit recording failed"));
    const { db } = adminDb([adminRow()]);
    await expect(
      run(tool().meta.name, testContext("admin", { db }), {
        instructionId: INSTRUCTION,
      }),
    ).rejects.toThrow("Audit recording failed");
  });
});

describe("administrator maturity write tools", () => {
  it("admin_fulfill_maturity_instruction passes the typed phrase and the grant's two-factor state", async () => {
    const { db, rpcs } = recordingDb(() => ({
      data: { fulfilled: true, reinvestment_id: null },
      error: null,
    }));
    const tool = toolNamed("admin_fulfill_maturity_instruction")!;
    const input = {
      instructionId: INSTRUCTION,
      actualRoiUgx: "300000",
      payoutReference: "TRANSFER-1",
      destinationVerified: "yes",
      intent: "propose",
    };
    expect(
      tool.meta.inputSchema.safeParse({ ...input, typedConfirmation: "no" })
        .success,
    ).toBe(false);
    expect(tool.meta.inputSchema.safeParse(input).success).toBe(false);
    const result = await run(tool.meta.name, testContext("admin", { db }), {
      ...input,
      typedConfirmation: "yes",
    });
    expect(result).toMatchObject({
      ok: true,
      data: { outcome: { fulfilled: true } },
    });
    expect(rpcs[0]).toMatchObject({
      rpc: "fulfill_maturity_instruction",
      args: {
        p_admin_id: ADMIN_ID,
        p_confirmation: "PROPOSE",
        p_admin_aal2: true,
        p_actual_roi_ugx: 300000,
      },
    });
  });

  it("admin_save_maturity_payout_destination refuses without two-factor before any read", async () => {
    const { db, queries, rpcs } = recordingDb(() => ({
      data: null,
      error: null,
    }));
    const result = await run(
      "admin_save_maturity_payout_destination",
      testContext("admin", { db, mfa: false }),
      {
        instructionId: INSTRUCTION,
        channel: "bank",
        providerLabel: "Example Bank",
        accountName: "Test Partner",
        referenceSource: "manual",
        accountReference: "BANK123456",
        verificationMethod: "in_person",
        offlineVerified: "yes",
      },
    );
    expect(result).toStrictEqual({
      ok: false,
      code: "mfa_required",
      message: "Complete administrator two-factor authentication first.",
    });
    expect(queries).toHaveLength(0);
    expect(rpcs).toHaveLength(0);
  });

  it("admin_save_maturity_payout_destination keeps the form's cross-field rules", () => {
    const schema = toolNamed("admin_save_maturity_payout_destination")!.meta
      .inputSchema;
    const base = {
      instructionId: INSTRUCTION,
      channel: "bank",
      providerLabel: "Example Bank",
      accountName: "Test Partner",
      verificationMethod: "phone",
      offlineVerified: "yes",
    };
    expect(
      schema.safeParse({
        ...base,
        referenceSource: "profile_phone",
        accountReference: "",
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...base,
        referenceSource: "manual",
        accountReference: "",
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...base,
        referenceSource: "manual",
        accountReference: "BANK123456",
        offlineVerified: "",
      }).success,
    ).toBe(false);
  });

  it("begin and reopen run the shared commands", async () => {
    const { db, rpcs } = recordingDb(() => ({ data: null, error: null }));
    await run("admin_begin_maturity_processing", testContext("admin", { db }), {
      instructionId: INSTRUCTION,
    });
    await run(
      "admin_reopen_maturity_instruction",
      testContext("admin", { db }),
      {
        instructionId: INSTRUCTION,
        notes: "Choose the cycle that is open now.",
      },
    );
    expect(rpcs.map((item) => item.rpc)).toStrictEqual([
      "begin_maturity_instruction_processing",
      "reopen_maturity_instruction",
    ]);
    expect(
      toolNamed("admin_begin_maturity_processing")!.meta.inputSchema.safeParse({
        instructionId: "not-a-uuid",
      }).success,
    ).toBe(false);
  });
});
