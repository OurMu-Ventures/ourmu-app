import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildReportData } from "@/lib/report-metrics";
import { reportRows } from "./report-fixture";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", () => ({
  audit: vi.fn(),
  requestId: vi.fn(),
  publicError: (error: { message?: string } | null, fallback: string) =>
    error?.message?.includes("actual return") ? error.message : fallback,
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/mcp/store", () => ({
  listGrants: vi.fn(),
  revokeGrants: vi.fn(),
}));
vi.mock("@/lib/admin-report", () => ({
  loadReportData: vi.fn(async () => buildReportData(reportRows)),
}));

import { loadReportData } from "@/lib/admin-report";
import {
  cycleReturnPreviewInput,
  cycleReturnRecordInput,
  previewCycleActualReturn,
  recordCycleActualReturn,
} from "@/lib/commands/cycle-returns";
import {
  completeOfflineReinvestment,
  offlineCompletionInput,
  offlineReinvestmentInput,
  offlineRevocationInput,
  recordOfflineReinvestment,
  revokeOfflineReinvestment,
} from "@/lib/commands/offline-reinvestment";
import { exportReport } from "@/lib/commands/reports";
import { audit, requestId } from "@/lib/db";
import { encodeCursor } from "@/lib/mcp/pagination";
import { adminLedgerTools } from "@/lib/mcp/tools/admin-money.ledger";
import {
  adminAllocateBankDeposit,
  adminMoneyToolMeta,
} from "@/lib/mcp/tools/admin-money.meta";
import { REPORT_VIEWS } from "@/lib/report-metrics";
import { reportPeriod } from "@/lib/report-period";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";

import {
  ADMIN_ID,
  CLIENT_ID,
  filtersOf,
  recordingDb,
  testContext,
  type RecordedQuery,
} from "./helpers/mcp-session";

// The ledger tools (activations, deposits, the register, partners, offline
// reinvestment, cycle returns, reports): their commands on the agent channel
// and their handlers over a recording database.

// Looked up in the area's own list, so this file does not depend on the
// other areas' tools being complete. The registry itself (every declared tool
// has one handler) is checked by mcp-server and mcp-tool-budget.
const toolNamed = (name: string) =>
  adminLedgerTools.find((tool) => tool.meta.name === name);

const UUID = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";
const OTHER = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a02";
const CYCLE = "c1000000-0000-4000-8000-000000000001";
const HASH = "ab".repeat(32);
const linkRequestId = vi.fn();
const call = {
  requestId: "call-request",
  tool: "t",
  confirmed: false,
  linkRequestId,
};

type Answer = { data?: unknown; error?: unknown; count?: number | null };
type Query = RecordedQuery | { rpc: string; args: unknown };

/** A database answering each table (or function) with a fixed result. */
function tables(answers: Record<string, Answer | ((query: Query) => Answer)>) {
  return recordingDb((query) => {
    const answer = answers["table" in query ? query.table : query.rpc];
    const result = typeof answer === "function" ? answer(query) : answer;
    return { data: null, error: null, ...result };
  });
}

function has(query: Query, method: string, ...args: unknown[]) {
  return (
    "table" in query &&
    query.calls.some(
      (item) =>
        item.method === method &&
        args.every((arg, index) => item.args[index] === arg),
    )
  );
}

async function run(name: string, input: Record<string, unknown>, db: unknown) {
  const tool = toolNamed(name)!;
  return tool.handler(
    testContext("admin", { db, requestIds: ["call-request"] }),
    tool.meta.inputSchema.parse(input) as Record<string, unknown>,
    call,
  );
}

function data(result: Awaited<ReturnType<typeof run>>) {
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  // Results differ per tool; the assertions below pin their shape.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return result.data as Record<string, any>;
}

function expectExplicitColumns(queries: RecordedQuery[]) {
  expect(queries.length).toBeGreaterThan(0);
  for (const query of queries) {
    expect(query.calls[0].method, query.table).toBe("select");
    expect(String(query.calls[0].args[0]), query.table).not.toMatch(/(^|,)\*/);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

const LEDGER_TOOLS = [
  "admin_list_pending_activations",
  "admin_list_bank_deposits",
  "admin_review_deposit",
  "admin_list_investments",
  "admin_search_partners",
  "admin_get_partner_portfolio",
  "admin_list_offline_reinvestment_candidates",
  "admin_review_offline_reinvestment",
  "admin_list_offline_authorizations",
  "admin_record_offline_reinvestment",
  "admin_complete_offline_reinvestment",
  "admin_revoke_offline_reinvestment",
  "admin_preview_cycle_actual_return",
  "admin_record_cycle_actual_return",
  "admin_report_get",
  "admin_report_details_list",
  "admin_report_export",
];

describe("ledger tool metadata", () => {
  it("registers every ledger tool for administrators only, none critical", () => {
    for (const name of LEDGER_TOOLS) {
      const meta = adminMoneyToolMeta.find((item) => item.name === name);
      expect(meta, name).toMatchObject({
        role: "admin",
        critical: false,
        emailCount: 0,
      });
      expect(toolNamed(name)?.meta, name).toBe(meta);
    }
    expect(adminLedgerTools).toHaveLength(LEDGER_TOOLS.length);
  });

  it("marks as writes exactly the tools that change or record something", () => {
    expect(
      LEDGER_TOOLS.filter(
        (name) => toolNamed(name)!.meta.kind === "write",
      ).sort(),
    ).toStrictEqual([
      "admin_complete_offline_reinvestment",
      "admin_record_cycle_actual_return",
      "admin_record_offline_reinvestment",
      "admin_report_export",
      "admin_revoke_offline_reinvestment",
    ]);
  });

  it("uses the commands' own input schemas", () => {
    expect(
      toolNamed("admin_record_offline_reinvestment")!.meta.inputSchema,
    ).toBe(offlineReinvestmentInput);
    expect(
      toolNamed("admin_revoke_offline_reinvestment")!.meta.inputSchema,
    ).toBe(offlineRevocationInput);
    expect(
      toolNamed("admin_preview_cycle_actual_return")!.meta.inputSchema,
    ).toBe(cycleReturnPreviewInput);
    expect(
      toolNamed("admin_record_cycle_actual_return")!.meta.inputSchema,
    ).toBe(cycleReturnRecordInput);
    // The completion tool renames the typed phrase; the id is the command's.
    const completion = toolNamed("admin_complete_offline_reinvestment")!.meta
      .inputSchema.shape;
    expect(completion.typedConfirmation).toBe(
      offlineCompletionInput.shape.confirmation,
    );
    expect(completion.authorizationId).toBe(
      offlineCompletionInput.shape.authorizationId,
    );
    expect(completion).not.toHaveProperty("confirmation");
  });

  it("keeps the attestations and typed phrases as required inputs", () => {
    const record = toolNamed("admin_record_offline_reinvestment")!.meta
      .inputSchema;
    const complete = {
      investmentId: UUID,
      cycleId: CYCLE,
      agreementHash: HASH,
      targetMaturityDate: "2027-03-31",
      targetReturnBps: 3000,
      amount: "169000.00",
      authorizedOn: "2026-10-20",
      method: "signed_document",
      evidenceReference: "Offline file AUTH-123",
      verificationNotes: "Identity and payment records checked",
      identityVerified: "yes",
      settlementChecked: "yes",
      agreementAccepted: "yes",
    };
    expect(record.safeParse(complete).success).toBe(true);
    for (const field of [
      "identityVerified",
      "settlementChecked",
      "agreementAccepted",
    ]) {
      expect(
        record.safeParse({ ...complete, [field]: undefined }).success,
        field,
      ).toBe(false);
      expect(
        record.safeParse({ ...complete, [field]: "no" }).success,
        field,
      ).toBe(false);
    }
    const completion = toolNamed("admin_complete_offline_reinvestment")!.meta
      .inputSchema;
    expect(completion.safeParse({ authorizationId: UUID }).success).toBe(false);
    expect(
      completion.safeParse({ authorizationId: UUID, typedConfirmation: "yes" })
        .success,
    ).toBe(false);
    const save = toolNamed("admin_record_cycle_actual_return")!.meta
      .inputSchema;
    expect(
      save.safeParse({
        cycleId: CYCLE,
        actualReturnBps: 2735,
        expectedRevision: 0,
        expectedInvestmentCount: 2,
        expectedPrincipalUgx: "458333.33",
        requestId: UUID,
      }).success,
    ).toBe(false);
  });

  it("offers every report view the pages offer", () => {
    const view = toolNamed("admin_report_details_list")!.meta.inputSchema.shape
      .view as { options: string[] };
    expect(view.options).toStrictEqual(Object.keys(REPORT_VIEWS));
  });
});

// ---------------------------------------------------------------------------
// Commands on the agent channel
// ---------------------------------------------------------------------------

describe("offline reinvestment commands called by an agent", () => {
  const evidence = offlineReinvestmentInput.parse({
    investmentId: UUID,
    cycleId: CYCLE,
    agreementHash: HASH,
    targetMaturityDate: "2027-03-31",
    targetReturnBps: "3000",
    amount: "169000.00",
    authorizedOn: "2026-10-20",
    method: "signed_document",
    evidenceReference: "Offline file AUTH-123",
    verificationNotes: "Identity and payment records checked",
    identityVerified: "yes",
    settlementChecked: "yes",
    agreementAccepted: "yes",
  });

  it("records under the caller, the call's request id and the grant's two-factor state", async () => {
    const { db, rpcs } = tables({
      record_offline_reinvestment: { data: OTHER },
    });
    const result = await recordOfflineReinvestment(
      testContext("admin", { db, requestIds: ["call-request"] }),
      evidence,
    );
    expect(result).toMatchObject({
      ok: true,
      data: { authorizationId: OTHER },
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "record_offline_reinvestment",
        args: {
          p_admin_id: ADMIN_ID,
          p_admin_aal2: true,
          p_request_id: "call-request",
          p_investment_id: UUID,
          p_cycle_id: CYCLE,
          p_agreement_hash: HASH,
          p_amount: 169000,
          p_authorized_on: "2026-10-20",
          p_method: "signed_document",
          p_evidence_reference: "Offline file AUTH-123",
          p_verification_notes: "Identity and payment records checked",
          p_target_maturity_date: "2027-03-31",
          p_target_return_bps: 3000,
          p_identity_verified: true,
          p_settlement_checked: true,
          p_agreement_accepted: true,
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/maturities/offline");
    // The agent path never touches a cookie session or the web's id source.
    expect(createClient).not.toHaveBeenCalled();
    expect(createAdminClient).not.toHaveBeenCalled();
    expect(requestId).not.toHaveBeenCalled();
  });

  it("refuses all three without two-factor, before the database", async () => {
    const { db, rpcs } = tables({});
    const ctx = () => testContext("admin", { db, mfa: false });
    for (const result of [
      await recordOfflineReinvestment(ctx(), evidence),
      await completeOfflineReinvestment(ctx(), {
        authorizationId: UUID,
        confirmation: "REINVEST",
      }),
      await revokeOfflineReinvestment(ctx(), {
        authorizationId: UUID,
        reason: "Partner withdrew the instruction",
      }),
    ]) {
      expect(result).toMatchObject({
        ok: false,
        code: "two_factor_required",
        message: "Complete administrator two-factor authentication first.",
      });
    }
    expect(rpcs).toStrictEqual([]);
  });

  it("completes with the typed phrase and returns the new investment", async () => {
    const { db, rpcs } = tables({
      complete_offline_reinvestment: { data: OTHER },
    });
    const result = await run(
      "admin_complete_offline_reinvestment",
      { authorizationId: UUID, typedConfirmation: "REINVEST" },
      db,
    );
    expect(result).toMatchObject({ ok: true, data: { investmentId: OTHER } });
    expect(rpcs[0].args).toStrictEqual({
      p_admin_id: ADMIN_ID,
      p_admin_aal2: true,
      p_request_id: "call-request",
      p_authorization_id: UUID,
      p_confirmation: "REINVEST",
    });
  });

  it("reports a refusal with the form's message and refreshes nothing", async () => {
    const { db } = tables({
      complete_offline_reinvestment: {
        error: { message: "Destination cycle capacity exceeded" },
      },
      revoke_offline_reinvestment: { error: { message: "secret detail" } },
    });
    expect(
      await run(
        "admin_complete_offline_reinvestment",
        { authorizationId: UUID, typedConfirmation: "REINVEST" },
        db,
      ),
    ).toStrictEqual({
      ok: false,
      code: "offline_reinvestment_not_completed",
      message: "Completion failed. No investment was created.",
    });
    expect(
      await run(
        "admin_revoke_offline_reinvestment",
        { authorizationId: UUID, reason: "Partner withdrew the instruction" },
        db,
      ),
    ).toStrictEqual({
      ok: false,
      code: "offline_authorization_not_revoked",
      message:
        "Revocation failed. Completed reinvestments cannot be revoked here.",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("revokes with the reason", async () => {
    const { db, rpcs } = tables({});
    const result = await run(
      "admin_revoke_offline_reinvestment",
      { authorizationId: UUID, reason: "  Partner withdrew the instruction " },
      db,
    );
    expect(result).toMatchObject({ ok: true, data: { authorizationId: UUID } });
    expect(rpcs[0]).toStrictEqual({
      rpc: "revoke_offline_reinvestment",
      args: {
        p_admin_id: ADMIN_ID,
        p_admin_aal2: true,
        p_request_id: "call-request",
        p_authorization_id: UUID,
        p_reason: "Partner withdrew the instruction",
      },
    });
  });
});

describe("cycle actual return", () => {
  const snapshot = {
    actual_return_bps: 2500,
    actual_return_revision: 3,
    investment_count: 2,
    test_investment_count: 1,
    principal_ugx: 458333.33,
    projected_profit_ugx: 137499.999,
    actual_profit_ugx: 125354.165755,
    total_value_ugx: 583687.495755,
    difference_from_projection_ugx: -12145.833245,
    late_entry: false,
    can_record: true,
    blocked_reason: null,
  };

  it("previews without changing anything and hands out the values the save needs", async () => {
    const { db, rpcs } = tables({
      preview_cycle_actual_return: { data: snapshot },
    });
    const result = await run(
      "admin_preview_cycle_actual_return",
      { cycleId: CYCLE, actualReturnPercent: "27.35" },
      db,
    );
    const preview = data(result);
    expect(rpcs).toStrictEqual([
      {
        rpc: "preview_cycle_actual_return",
        args: {
          p_admin_id: ADMIN_ID,
          p_admin_aal2: true,
          p_cycle_id: CYCLE,
          p_actual_return_bps: 2735,
        },
      },
    ]);
    expect(preview).toMatchObject({
      cycleId: CYCLE,
      actualReturnBps: 2735,
      previousActualReturnBps: 2500,
      revision: 3,
      investmentCount: 2,
      testInvestmentCount: 1,
      principalUgx: 458333.33,
      differenceUgx: -12145.833245,
    });
    // A request id of its own for the save, never this read's.
    expect(preview.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(preview.requestId).not.toBe("call-request");
    // Everything the save requires comes straight from the preview.
    expect(
      cycleReturnRecordInput.safeParse({
        cycleId: preview.cycleId,
        actualReturnBps: preview.actualReturnBps,
        expectedRevision: preview.revision,
        expectedInvestmentCount: preview.investmentCount,
        expectedPrincipalUgx: String(preview.principalUgx),
        requestId: preview.requestId,
        confirmed: "yes",
      }).success,
    ).toBe(true);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("refuses a bad percentage or a blocked cycle with the form's words", async () => {
    const blocked = tables({
      preview_cycle_actual_return: {
        data: { ...snapshot, can_record: false, blocked_reason: "locked" },
      },
    });
    expect(
      await run(
        "admin_preview_cycle_actual_return",
        { cycleId: CYCLE, actualReturnPercent: "27.355" },
        blocked.db,
      ),
    ).toMatchObject({
      ok: false,
      code: "invalid_percent",
      message:
        "Enter a return between 0% and 1,000% with up to two decimal places.",
    });
    expect(blocked.rpcs).toStrictEqual([]);
    expect(
      await run(
        "admin_preview_cycle_actual_return",
        { cycleId: CYCLE, actualReturnPercent: "27.35" },
        blocked.db,
      ),
    ).toMatchObject({
      ok: false,
      code: "cycle_return_blocked",
      message:
        "The actual return is locked at maturity and can no longer be revised.",
    });
  });

  it.each([false, true])(
    "links only new cycle return audit rows (unchanged: %s)",
    async (unchanged) => {
      const { db, rpcs } = tables({
        record_cycle_actual_return: { data: { unchanged } },
      });
      const result = await run(
        "admin_record_cycle_actual_return",
        {
          cycleId: CYCLE,
          actualReturnBps: 2735,
          expectedRevision: 3,
          expectedInvestmentCount: 2,
          expectedPrincipalUgx: "458333.33",
          requestId: UUID,
          confirmed: "yes",
        },
        db,
      );
      expect(result).toMatchObject({
        ok: true,
        data: { requestId: UUID, unchanged },
      });
      expect(rpcs[0].args).toStrictEqual({
        p_admin_id: ADMIN_ID,
        p_admin_aal2: true,
        p_cycle_id: CYCLE,
        p_actual_return_bps: 2735,
        p_expected_revision: 3,
        p_expected_investment_count: 2,
        p_expected_principal_ugx: 458333.33,
        p_confirmed: true,
        p_request_id: UUID,
      });
      if (unchanged) {
        expect(linkRequestId).not.toHaveBeenCalled();
      } else {
        expect(linkRequestId).toHaveBeenCalledExactlyOnceWith(UUID);
      }
      expect(revalidatePath).toHaveBeenCalledWith("/investments", "layout");
    },
  );

  it("does not link or refresh when the database refuses a stale preview", async () => {
    const stale =
      "the actual return changed since you loaded this page; review the refreshed figures and confirm again";
    const { db } = tables({
      record_cycle_actual_return: { error: { message: stale } },
    });
    const result = await recordCycleActualReturn(
      testContext("admin", { db }),
      cycleReturnRecordInput.parse({
        cycleId: CYCLE,
        actualReturnBps: "2735",
        expectedRevision: "3",
        expectedInvestmentCount: "2",
        expectedPrincipalUgx: "458333.33",
        requestId: UUID,
        confirmed: "yes",
      }),
    );
    expect(result).toStrictEqual({
      ok: false,
      code: "cycle_return_not_saved",
      message: stale,
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("needs two-factor for the preview and the save", async () => {
    const { db, rpcs } = tables({});
    const ctx = testContext("admin", { db, mfa: false });
    expect(
      await previewCycleActualReturn(ctx, {
        cycleId: CYCLE,
        actualReturnPercent: "27.35",
      }),
    ).toMatchObject({ ok: false, code: "two_factor_required" });
    expect(rpcs).toStrictEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Read tools
// ---------------------------------------------------------------------------

describe("admin_list_pending_activations", () => {
  const reservation = (id: string) => ({
    id,
    status: "reserved",
    principal_ugx: 500000,
    requested_at: "2026-11-01T08:00:00+00:00",
    maturity_date: "2027-03-31",
    is_test: false,
    policy_version: "auto_cycle_v1",
    investment_accounts: { name: "Main Account" },
    profiles: { legal_name: "Jane Doe", email: "jane@example.test" },
    investment_cycles: { name: "November 2026" },
  });

  it("returns the queue the page shows, with the slips of each reservation", async () => {
    const { db, queries } = tables({
      investments: { data: [reservation(UUID), reservation(OTHER)], count: 7 },
      deposit_slips: {
        data: [
          {
            id: "slip-1",
            investment_id: UUID,
            investor_id: "partner-1",
            path: "partner-1/secret-path.pdf",
            mime: "application/pdf",
            bytes: 1200,
            state: "ready",
            created_at: "2026-11-01T09:00:00+00:00",
            expires_at: "2026-12-01T09:00:00+00:00",
          },
        ],
      },
    });
    const result = data(
      await run("admin_list_pending_activations", { limit: 1 }, db),
    );
    expect(result).toStrictEqual({
      total: 7,
      items: [
        {
          investment_id: UUID,
          partner_name: "Jane Doe",
          partner_email: "jane@example.test",
          account_name: "Main Account",
          cycle_name: "November 2026",
          principal_ugx: 500000,
          requested_at: "2026-11-01T08:00:00+00:00",
          maturity_date: "2027-03-31",
          status: "Reserved",
          is_test: false,
          deposit_slips: [{ id: "slip-1", mime: "application/pdf" }],
        },
      ],
      next_cursor: encodeCursor({ offset: 1 }),
    });
    // The storage path of a slip never leaves the server.
    expect(JSON.stringify(result)).not.toContain("secret-path");
    expect(filtersOf(queries[0])).toStrictEqual([
      ["eq", "status", "reserved"],
      ["eq", "record_origin", "portal"],
      ["eq", "payout_basis", "projected"],
    ]);
    expect(queries[0].calls.at(-1)).toStrictEqual({
      method: "range",
      args: [0, 1],
    });
    // Slips are read only for the reservations on this page.
    expect(filtersOf(queries[1])).toStrictEqual([
      ["in", "investment_id", [UUID]],
      ["eq", "state", "ready"],
    ]);
    expectExplicitColumns(queries);
  });

  it("continues from a cursor and refuses one it did not issue", async () => {
    const { db, queries } = tables({ investments: { data: [], count: 7 } });
    await run(
      "admin_list_pending_activations",
      { limit: 2, cursor: encodeCursor({ offset: 4 }) },
      db,
    );
    expect(queries[0].calls.at(-1)).toStrictEqual({
      method: "range",
      args: [4, 6],
    });
    // No reservations on the page: the slips are not read at all.
    expect(queries).toHaveLength(1);
    expect(
      await run("admin_list_pending_activations", { cursor: "nonsense" }, db),
    ).toMatchObject({ ok: false, code: "invalid_cursor" });
    expect(queries).toHaveLength(1);
  });
});

describe("deposit tools", () => {
  const deposit = (id: string) => ({
    id,
    bank_reference: `REF-${id}`,
    received_amount_ugx: "3000000",
    received_date: "2026-11-20",
    received_at: null,
    posted_at: "2026-11-20T10:00:00+00:00",
    authorization_method: "email",
    authorized_on: "2026-11-19",
    evidence_reference: "Mailbox: split instruction",
    allocation_count: 2,
    is_test: false,
    investor: { legal_name: "Jane Doe" },
    poster: { legal_name: "Admin One" },
    investment_cycles: { name: "November 2026" },
    bank_receipts: [
      {
        investment_id: OTHER,
        received_amount_ugx: "1000000",
        allocation_kind: "offline_placement",
        deposit_line: 2,
        investments: { investment_accounts: { name: "School Fees" } },
      },
      {
        investment_id: UUID,
        received_amount_ugx: "2000000",
        allocation_kind: "reservation",
        deposit_line: 1,
        investments: { investment_accounts: { name: "Main Account" } },
      },
    ],
  });

  it("lists the page's 25 most recent deposits with their lines in order", async () => {
    const { db, queries } = tables({
      bank_deposits: { data: [deposit("a"), deposit("b"), deposit("c")] },
    });
    const result = data(
      await run("admin_list_bank_deposits", { limit: 2 }, db),
    );
    expect(queries[0].calls.at(-1)).toStrictEqual({
      method: "limit",
      args: [25],
    });
    expect(result.total).toBe(3);
    expect(result.next_cursor).toBe(encodeCursor({ offset: 2 }));
    expect(result.items).toHaveLength(2);
    expect(result.items[0]).toMatchObject({
      deposit_id: "a",
      bank_reference: "REF-a",
      received_amount_ugx: 3000000,
      partner_name: "Jane Doe",
      posted_by: "Admin One",
      cycle_name: "November 2026",
      allocations: [
        {
          investment_id: UUID,
          amount_ugx: 2000000,
          account_name: "Main Account",
          kind: "reservation",
        },
        {
          investment_id: OTHER,
          amount_ugx: 1000000,
          account_name: "School Fees",
          kind: "offline_placement",
        },
      ],
    });
    const last = data(
      await run(
        "admin_list_bank_deposits",
        { limit: 2, cursor: result.next_cursor },
        db,
      ),
    );
    expect(last.items).toHaveLength(1);
    expect(last.next_cursor).toBeNull();
    expectExplicitColumns(queries);
  });

  const cycle = {
    id: CYCLE,
    name: "November 2026",
    status: "open",
    opens_at: "2026-11-01T00:00:00+03:00",
    closes_at: "2026-12-01T00:00:00+03:00",
    maturity_date: "2027-03-31",
    capacity_ugx: 100000000,
    projected_return_bps: 2500,
    agreement_versions: {
      id: OTHER,
      version: "2026.3",
      title: "Participation Agreement",
      template_markdown: "Agreement text.",
      content_hash: HASH,
      is_legally_approved: true,
      published_at: "2026-10-30T00:00:00+00:00",
    },
  };
  const reviewDb = (cycles: unknown[]) =>
    tables({
      profiles: (query) =>
        has(query, "maybeSingle")
          ? { data: { investment_limit_ugx: 80000000, kyc_status: "verified" } }
          : {
              data: [
                {
                  id: UUID,
                  legal_name: "Jane Doe",
                  email: "jane@example.test",
                  is_test: false,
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
          : has(query, "eq", "investor_id", UUID)
            ? { data: [{ principal_ugx: 500000 }, { principal_ugx: 250000 }] }
            : { data: [{ principal_ugx: 4000000 }] },
    });

  it("reviews a deposit and returns exactly what the allocation requires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T09:00:00Z"));
    const { db, queries } = reviewDb([cycle]);
    const first = data(
      await run(
        "admin_review_deposit",
        { partnerId: UUID, paidDate: "2026-11-20" },
        db,
      ),
    );
    expect(first).toMatchObject({
      can_allocate: true,
      partner: { id: UUID, legal_name: "Jane Doe" },
      received_date: "2026-11-20",
      cycle: {
        id: CYCLE,
        name: "November 2026",
        closed: false,
        capacity_ugx: 100000000,
        capacity_used_ugx: 4000000,
      },
      partner_limit_ugx: 80000000,
      partner_in_cycle_ugx: 750000,
      investorId: UUID,
      cycleId: CYCLE,
      agreementHash: HASH,
      agreement: { version: "2026.3", title: "Participation Agreement" },
      accounts: [{ id: "account-1", name: "Main Account" }],
      reservations: [
        {
          investment_id: "reservation-1",
          account_id: "account-1",
          account_name: "Main Account",
          amount_ugx: "500000",
        },
      ],
    });
    // The page's rule: a cycle intersecting the Uganda payment day.
    const cycleQuery = queries.find(
      (query) => query.table === "investment_cycles",
    )!;
    expect(cycleQuery.calls).toContainEqual({
      method: "lt",
      args: ["opens_at", "2026-11-20T21:00:00.000Z"],
    });
    expect(cycleQuery.calls).toContainEqual({
      method: "gt",
      args: ["closes_at", "2026-11-19T21:00:00.000Z"],
    });
    // Every partner-scoped read names the partner.
    for (const query of queries.filter((item) =>
      ["investment_accounts"].includes(item.table),
    )) {
      expect(filtersOf(query)).toContainEqual(["eq", "investor_id", UUID]);
    }
    // One request id per review, as one per rendered form.
    const second = data(
      await run(
        "admin_review_deposit",
        { partnerId: UUID, paidDate: "2026-11-20" },
        db,
      ),
    );
    expect(first.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.requestId).not.toBe(first.requestId);
    // What comes back is accepted by the allocation tool as it stands.
    const allocation = adminAllocateBankDeposit.inputSchema;
    expect(
      allocation.safeParse({
        requestId: first.requestId,
        investorId: first.investorId,
        cycleId: first.cycleId,
        agreementHash: first.agreementHash,
        bankReference: "DEP-1",
        receivedAmountUgx: "500000",
        receivedDate: first.received_date,
        receivedTime: "",
        authorizedOn: "2026-11-19",
        authorizationMethod: "email",
        evidenceReference: "Mailbox: split instruction",
        verificationNotes: "Matched the statement line.",
        identityVerified: "yes",
        splitVerified: "yes",
        typedConfirmation: "ALLOCATE",
        allocations: [
          {
            kind: "reservation",
            investment_id: UUID,
            account_id: UUID,
            amount_ugx: "500000",
          },
        ],
      }).success,
    ).toBe(true);
    expectExplicitColumns(queries);
  });

  it("answers like the page when the date or the cycle does not allow a review", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T09:00:00Z"));
    const review = (db: unknown, paidDate: string, partnerId = UUID) =>
      run("admin_review_deposit", { partnerId, paidDate }, db);
    expect(await review(reviewDb([cycle]).db, "2026-11-22")).toMatchObject({
      ok: false,
      code: "payment_date_in_future",
      message: "The payment date cannot be in the future.",
    });
    expect(await review(reviewDb([]).db, "2026-11-20")).toMatchObject({
      ok: false,
      code: "no_cycle",
      message: "No investment cycle covers this payment date.",
    });
    expect(
      await review(reviewDb([cycle, cycle]).db, "2026-11-20"),
    ).toMatchObject({ ok: false, code: "several_cycles" });
    expect(
      await review(reviewDb([cycle]).db, "2026-11-20", OTHER),
    ).toMatchObject({ ok: false, code: "partner_unavailable" });
    // No approved agreement: the figures, but nothing to allocate with.
    const unapproved = data(
      await review(
        reviewDb([
          {
            ...cycle,
            agreement_versions: {
              ...cycle.agreement_versions,
              is_legally_approved: false,
            },
          },
        ]).db,
        "2026-11-20",
      ),
    );
    expect(unapproved.can_allocate).toBe(false);
    for (const key of [
      "requestId",
      "cycleId",
      "agreementHash",
      "agreement",
      "reservations",
    ]) {
      expect(unapproved).not.toHaveProperty(key);
    }
  });
});

describe("admin_list_investments", () => {
  const record = {
    id: UUID,
    investor_id: null,
    legacy_partner_id: "legacy-1",
    cycle_id: CYCLE,
    record_origin: "legacy_import",
    status: "matured",
    units: 4,
    principal_ugx: 500000,
    projected_value_ugx: 650000,
    reported_payout_ugx: null,
    requested_at: "2026-01-05T08:00:00+00:00",
    maturity_date: "2026-06-30",
    investment_accounts: null,
    profiles: { legal_name: "Jane Doe", email: "private@example.test" },
    investment_cycles: { name: "January 2026" },
    legacy_partner_identities: {
      canonical_name: "J. Doe",
      normalized_email: "legacy-private@example.test",
      profile_id: OTHER,
    },
    investment_receipts: [
      { id: "receipt-1", receipt_number: "R-001", pdf_status: "ready" },
    ],
  };
  const register = (extra: Record<string, Answer> = {}) =>
    tables({
      investment_cycles: { data: [{ id: CYCLE, name: "January 2026" }] },
      investments: { data: [record], count: 1 },
      ...extra,
    });

  it("returns what the register shows and nothing the page hides", async () => {
    const { db, queries } = register();
    const result = data(await run("admin_list_investments", {}, db));
    expect(result).toStrictEqual({
      total: 1,
      partner: null,
      items: [
        {
          investment_id: UUID,
          owner: { kind: "profile", id: OTHER },
          owner_name: "Jane Doe",
          account_name: "Unclaimed",
          cycle_id: CYCLE,
          cycle_name: "January 2026",
          units: 4,
          principal_ugx: 500000,
          projected_payout_ugx: 650000,
          reported_payout_ugx: null,
          requested_at: "2026-01-05T08:00:00+00:00",
          maturity_date: "2026-06-30",
          record_origin: "legacy_import",
          status: "Matured",
          receipt: {
            id: "receipt-1",
            receipt_number: "R-001",
            pdf_status: "ready",
          },
        },
      ],
      next_cursor: null,
    });
    // The page loads these addresses but never shows them.
    expect(JSON.stringify(result)).not.toContain("private@example.test");
    expectExplicitColumns(queries);
  });

  it("filters by a resolved partner and a known cycle, like the page", async () => {
    const { db, queries } = register({
      profiles: {
        data: {
          id: OTHER,
          legal_name: "Jane Doe",
          email: "jane@example.test",
          access_status: "active",
          kyc_status: "verified",
          is_test: false,
        },
      },
      legacy_partner_identities: {
        data: [{ id: "legacy-1", canonical_name: "J. Doe" }],
      },
      account_emails: { data: [] },
    });
    const result = data(
      await run(
        "admin_list_investments",
        { partner: `profile:${OTHER}`, cycleId: CYCLE },
        db,
      ),
    );
    expect(result.partner).toStrictEqual({
      ref: { kind: "profile", id: OTHER },
      name: "Jane Doe",
    });
    const investments = queries.find((query) => query.table === "investments")!;
    expect(investments.calls).toContainEqual({
      method: "or",
      args: [`investor_id.eq.${OTHER},legacy_partner_id.in.(legacy-1)`],
    });
    expect(investments.calls).toContainEqual({
      method: "eq",
      args: ["cycle_id", CYCLE],
    });
  });

  it("refuses an unknown partner or cycle without reading the register", async () => {
    for (const input of [
      { partner: "profile:not-an-id" },
      { partner: `profile:${OTHER}` },
      { cycleId: OTHER },
    ]) {
      const { db, queries } = register();
      expect(await run("admin_list_investments", input, db)).toMatchObject({
        ok: false,
        code: "invalid_filter",
        message: "Select a valid partner and cycle to view investments.",
      });
      expect(queries.some((query) => query.table === "investments")).toBe(
        false,
      );
    }
  });
});

describe("partner tools", () => {
  const directory = () =>
    tables({
      profiles: (query) =>
        has(query, "maybeSingle")
          ? {
              data: {
                id: UUID,
                legal_name: "Jane Doe",
                email: "jane@example.test",
                access_status: "active",
                kyc_status: "verified",
                is_test: false,
              },
            }
          : {
              data: [
                {
                  id: UUID,
                  legal_name: "Jane Doe",
                  email: "jane@example.test",
                  access_status: "active",
                  kyc_status: "verified",
                  is_test: false,
                },
              ],
              count: 1,
            },
      account_emails: (query) =>
        has(query, "range")
          ? {
              data: [
                {
                  id: "email-1",
                  user_id: UUID,
                  email: "work@example.test",
                  verified_at: null,
                  created_at: "2026-01-01T00:00:00+00:00",
                },
              ],
              count: 1,
            }
          : { data: [{ email: "work@example.test", verified_at: null }] },
      legacy_partner_identities: (query) =>
        has(query, "maybeSingle")
          ? {
              data: {
                id: OTHER,
                canonical_name: "J. Doe",
                normalized_email: null,
                normalized_phone: "+256700123456",
                profile_id: UUID,
                import_batches: { status: "accepted" },
              },
            }
          : has(query, "range")
            ? {
                data: [
                  {
                    id: OTHER,
                    canonical_name: "Old Partner",
                    normalized_email: null,
                    normalized_phone: "+256700123456",
                    source_aliases: ["O. Partner", "Old P.", "OP", "Fourth"],
                    profile_id: null,
                    import_batches: { status: "pending" },
                  },
                ],
                count: 1,
              }
            : { data: [{ id: OTHER, canonical_name: "J. Doe" }] },
      investments: {
        data: [
          {
            id: "investment-1",
            cycle_id: CYCLE,
            status: "active",
            record_origin: "portal",
            alias: null,
            principal_ugx: 1000000,
            projected_return_ugx: 300000,
            projected_value_ugx: 1300000,
            maturity_date: "2099-12-31",
            requested_at: "2026-06-02T10:00:00+00:00",
            payout_basis: "projected",
            reported_return_ugx: null,
            reported_payout_ugx: null,
            is_test: false,
            administratively_archived_at: null,
            offline_settlement_id: null,
            investment_cycles: {
              name: "June 2026",
              opens_at: "2026-06-01T00:00:00+00:00",
              actual_return_bps: null,
              legacy_settlement: false,
            },
            import_batches: null,
            maturity_instructions: null,
            investment_receipts: {
              id: "receipt-1",
              receipt_number: "R-001",
              pdf_status: "ready",
            },
            offline_reinvestment_authorizations: [],
          },
        ],
        count: 1,
      },
    });

  it("searches the directory the page shows, masking phones", async () => {
    const { db, queries } = directory();
    const all = data(await run("admin_search_partners", {}, db));
    expect(all.total).toBe(2);
    expect(all.items).toStrictEqual([
      {
        ref: { kind: "profile", id: UUID },
        name: "Jane Doe",
        email: "jane@example.test",
        additional_emails: [{ email: "work@example.test", verified: false }],
        imported_names: [],
        access: "active",
        kyc_status: "verified",
        is_test: false,
        phone_hint: null,
      },
      {
        ref: { kind: "legacy", id: OTHER },
        name: "Old Partner",
        email: null,
        additional_emails: [],
        // The page shows at most three imported names.
        imported_names: ["O. Partner", "Old P.", "OP"],
        access: "Import not accepted",
        kyc_status: null,
        is_test: false,
        phone_hint: "•••• 3456",
      },
    ]);
    expect(JSON.stringify(all)).not.toContain("256700123456");
    expectExplicitColumns(queries);
    const unclaimed = data(
      await run("admin_search_partners", { unclaimedOnly: true }, db),
    );
    expect(unclaimed.items.map((item: { name: string }) => item.name)).toEqual([
      "Old Partner",
    ]);
    const searched = data(
      await run("admin_search_partners", { query: " jane " }, db),
    );
    expect(searched.items.map((item: { name: string }) => item.name)).toEqual([
      "Jane Doe",
    ]);
    expect(
      await run("admin_search_partners", { cursor: "nonsense" }, db),
    ).toMatchObject({ ok: false, code: "invalid_cursor" });
  });

  it("returns a partner's identity, whole-portfolio totals and records", async () => {
    const { db, queries } = directory();
    const result = data(
      await run(
        "admin_get_partner_portfolio",
        { kind: "profile", id: UUID },
        db,
      ),
    );
    expect(result.partner).toStrictEqual({
      ref: { kind: "profile", id: UUID },
      name: "Jane Doe",
      email: "jane@example.test",
      additional_emails: [{ email: "work@example.test", verified: false }],
      access_status: "active",
      kyc_status: "verified",
      is_test: false,
      linked_imported_names: ["J. Doe"],
      linked_to_login: true,
    });
    expect(result.resolved_from).toBeNull();
    expect(result.totals).toMatchObject({
      active: { count: 1, principalUgx: 1000000, valueUgx: 1300000 },
      counts: { all: 1, active: 1 },
    });
    expect(result.cycles).toStrictEqual([{ id: CYCLE, name: "June 2026" }]);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      investment_id: "investment-1",
      cycle_id: CYCLE,
      state: "active",
      principal_ugx: 1000000,
      value_ugx: 1300000,
      value_basis: "projected",
      receipt: { id: "receipt-1", number: "R-001", status: "ready" },
    });
    // The records are read with the resolved partner's own filter.
    expect(
      queries.find((query) => query.table === "investments")!.calls,
    ).toContainEqual({
      method: "or",
      args: [`investor_id.eq.${UUID},legacy_partner_id.in.(${OTHER})`],
    });
    expectExplicitColumns(queries);
    // A filter narrows the records, never the totals.
    const settled = data(
      await run(
        "admin_get_partner_portfolio",
        { kind: "profile", id: UUID, status: "settled", cycleId: OTHER },
        db,
      ),
    );
    expect(settled.items).toStrictEqual([]);
    expect(settled.ignored_filter).toBe(true);
    expect(settled.totals).toStrictEqual(result.totals);
  });

  it("follows a linked imported identity to its account, as the page redirects", async () => {
    const result = data(
      await run(
        "admin_get_partner_portfolio",
        { kind: "legacy", id: OTHER },
        directory().db,
      ),
    );
    expect(result.partner.ref).toStrictEqual({ kind: "profile", id: UUID });
    expect(result.resolved_from).toStrictEqual({ kind: "legacy", id: OTHER });
  });

  it("answers not found for a malformed or unknown partner", async () => {
    const empty = tables({});
    expect(
      await run(
        "admin_get_partner_portfolio",
        { kind: "profile", id: "nope" },
        empty.db,
      ),
    ).toMatchObject({ ok: false, code: "partner_not_found" });
    expect(empty.queries).toHaveLength(0);
    expect(
      await run(
        "admin_get_partner_portfolio",
        { kind: "profile", id: UUID },
        empty.db,
      ),
    ).toMatchObject({ ok: false, code: "partner_not_found" });
  });
});

describe("offline reinvestment reads", () => {
  const candidate = {
    id: UUID,
    principal_ugx: 130000,
    maturity_date: "2026-09-30",
    legacy_partner_identities: { canonical_name: "Old Partner" },
    investment_cycles: { name: "April 2026", actual_return_bps: 3000 },
  };
  const destination = {
    id: CYCLE,
    name: "November 2026",
    opens_at: "2026-11-01T00:00:00+03:00",
    closes_at: "2026-12-01T00:00:00+03:00",
    maturity_date: "2027-03-31",
    projected_return_bps: 2500,
    agreement_versions: {
      id: OTHER,
      version: "2026.3",
      title: "Participation Agreement",
      template_markdown: "Agreement text.",
      content_hash: HASH,
      is_legally_approved: true,
      published_at: "2026-10-30T00:00:00+00:00",
    },
  };

  it("lists the candidates the page offers", async () => {
    const { db, queries } = tables({ investments: { data: [candidate] } });
    const result = data(
      await run("admin_list_offline_reinvestment_candidates", {}, db),
    );
    expect(result).toStrictEqual({
      total: 1,
      items: [
        {
          investment_id: UUID,
          partner_name: "Old Partner",
          cycle_name: "April 2026",
          principal_ugx: 130000,
          maturity_date: "2026-09-30",
        },
      ],
      next_cursor: null,
      truncated: false,
    });
    expect(filtersOf(queries[0])).toStrictEqual([
      ["eq", "status", "matured"],
      ["is", "investor_id", null],
      ["neq", "payout_basis", "reported_paid"],
      ["is", "administratively_archived_at", null],
    ]);
    expect(queries[0].calls.at(-1)).toStrictEqual({
      method: "limit",
      args: [250],
    });
    expectExplicitColumns(queries);
  });

  it("reviews one and returns exactly what recording requires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-21T09:00:00Z"));
    const { db, queries } = tables({
      investments: { data: [candidate] },
      investment_cycles: { data: [destination] },
    });
    const result = data(
      await run(
        "admin_review_offline_reinvestment",
        { investmentId: UUID },
        db,
      ),
    );
    expect(result).toMatchObject({
      can_record: true,
      source: {
        investment_id: UUID,
        partner_name: "Old Partner",
        principal_ugx: 130000,
        full_reinvestment_ugx: "169000.00",
      },
      destination: {
        cycle_name: "November 2026",
        agreement_version: "2026.3",
        agreement_title: "Participation Agreement",
      },
      investmentId: UUID,
      cycleId: CYCLE,
      agreementHash: HASH,
      amount: "169000.00",
      targetMaturityDate: "2027-03-31",
      targetReturnBps: 2500,
    });
    // What comes back is accepted by the record tool as it stands.
    expect(
      offlineReinvestmentInput.safeParse({
        investmentId: result.investmentId,
        cycleId: result.cycleId,
        agreementHash: result.agreementHash,
        amount: result.amount,
        targetMaturityDate: result.targetMaturityDate,
        targetReturnBps: result.targetReturnBps,
        authorizedOn: "2026-11-20",
        method: "in_person",
        evidenceReference: "Offline file AUTH-123",
        verificationNotes: "Identity and payment records checked",
        identityVerified: "yes",
        settlementChecked: "yes",
        agreementAccepted: "yes",
      }).success,
    ).toBe(true);
    expectExplicitColumns(queries);
  });

  it("says what is missing instead of handing out terms", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-05T09:00:00Z"));
    const closed = data(
      await run(
        "admin_review_offline_reinvestment",
        { investmentId: UUID },
        tables({
          investments: { data: [candidate] },
          investment_cycles: { data: [destination] },
        }).db,
      ),
    );
    expect(closed.can_record).toBe(false);
    expect(closed).not.toHaveProperty("cycleId");
    expect(closed).not.toHaveProperty("agreementHash");
    const noReturn = data(
      await run(
        "admin_review_offline_reinvestment",
        { investmentId: UUID },
        tables({
          investments: {
            data: [
              {
                ...candidate,
                investment_cycles: {
                  name: "April 2026",
                  actual_return_bps: null,
                },
              },
            ],
          },
          investment_cycles: { data: [destination] },
        }).db,
      ),
    );
    expect(noReturn).toMatchObject({
      can_record: false,
      source: { full_reinvestment_ugx: null },
    });
    expect(
      await run(
        "admin_review_offline_reinvestment",
        { investmentId: OTHER },
        tables({ investments: { data: [candidate] } }).db,
      ),
    ).toMatchObject({ ok: false, code: "investment_unavailable" });
  });

  it("lists authorizations with the outcome fields the page shows for each status", async () => {
    const authorization = (status: string) => ({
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
    });
    const { db, queries } = tables({
      offline_reinvestment_authorizations: {
        data: ["recorded", "fulfilled", "revoked"].map(authorization),
      },
    });
    const result = data(
      await run("admin_list_offline_authorizations", { limit: 3 }, db),
    );
    expect(queries[0].calls.at(-1)).toStrictEqual({
      method: "range",
      args: [0, 3],
    });
    expect(result.next_cursor).toBeNull();
    expect(result.items[0]).toStrictEqual({
      authorization_id: "authorization-recorded",
      partner_name: "Old Partner",
      amount_ugx: 169000,
      status: "recorded",
      destination_cycle: "November 2026",
      agreement_version: "2026.3",
      authorized_on: "2026-10-20",
      method: "signed_document",
      recorded_by: "Admin One",
      target_maturity_date: "2027-03-31",
      target_return_bps: 2500,
      evidence_reference: "Offline file AUTH-123",
      verification_notes: "Identity and payment records checked",
      fulfilled_investment_id: null,
      revocation_reason: null,
    });
    expect(result.items[1]).toMatchObject({
      fulfilled_investment_id: "investment-9",
      revocation_reason: null,
    });
    expect(result.items[2]).toMatchObject({
      fulfilled_investment_id: null,
      revocation_reason: "Partner withdrew the instruction",
    });
    expectExplicitColumns(queries);
  });
});

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

describe("report tools", () => {
  const october = { from: "2026-10-01", to: "2026-10-31" };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-02T12:00:00Z"));
  });

  it("admin_report_get returns the page's figures and comparison", async () => {
    const result = data(await run("admin_report_get", october, {}));
    expect(result.period).toStrictEqual(october);
    expect(result.previous_period).toStrictEqual({
      from: "2026-09-01",
      to: "2026-09-30",
    });
    // Principal activated: 4.25m against September's 1m, as the page shows.
    expect(result.current.principal).toBe(4_250_000);
    expect(result.previous.principal).toBe(1_000_000);
    // Cash records begin partway through the comparison: no cash comparison.
    expect(result.previous.cash).toBeNull();
    expect(result.cash_note).toContain("without a comparison");
    expect(result.last_12_months).toHaveLength(12);
    expect(Object.keys(result.last_12_months[0].figures)).toStrictEqual([
      "principal",
      "newCash",
      "withdrawn",
      "reinvested",
      "newPartners",
      "activePartners",
    ]);
    const november = data(
      await run(
        "admin_report_get",
        { from: "2026-11-01", to: "2026-11-30" },
        {},
      ),
    );
    expect(november.previous.cash).toMatchObject({ newCash: 650_000 });
    expect(november.cash_note).toBeNull();
  });

  it("defaults to month to date and refuses a period the page refuses", async () => {
    const result = data(await run("admin_report_get", {}, {}));
    expect(result.period).toStrictEqual({
      from: "2026-12-01",
      to: "2026-12-02",
    });
    for (const input of [
      { from: "2026-10-31", to: "2026-10-01" },
      { from: "2026-10-01" },
      { from: "2026-12-01", to: "2026-12-03" },
    ]) {
      vi.mocked(loadReportData).mockClear();
      expect(await run("admin_report_get", input, {})).toMatchObject({
        ok: false,
        code: "invalid_period",
        message: "Choose a valid start and end date through today in Kampala.",
      });
      expect(loadReportData).not.toHaveBeenCalled();
    }
  });

  it("admin_report_details_list pages the records behind a figure and records nothing", async () => {
    const first = data(
      await run(
        "admin_report_details_list",
        { view: "partners", ...october, limit: 3 },
        {},
      ),
    );
    expect(first).toMatchObject({
      view: "partners",
      from: "2026-10-01",
      to: "2026-10-31",
      total: 4,
    });
    expect(
      first.columns.map((column: { label: string }) => column.label),
    ).toEqual([
      "Partner",
      "Status at period end",
      "Active placements",
      "Active principal (UGX)",
      "Share of active principal",
    ]);
    expect(first.items).toHaveLength(3);
    expect(first.items[0].cells.slice(0, 4)).toStrictEqual([
      "Legacy One",
      "Active",
      2,
      4_500_000,
    ]);
    const rest = data(
      await run(
        "admin_report_details_list",
        { view: "partners", ...october, limit: 3, cursor: first.next_cursor },
        {},
      ),
    );
    expect(rest.items).toHaveLength(1);
    expect(rest.next_cursor).toBeNull();
    // The trend always covers the last 12 months.
    const trend = data(
      await run(
        "admin_report_details_list",
        { view: "trend", from: "2020-01-01", to: "2020-01-31" },
        {},
      ),
    );
    expect(trend).toMatchObject({
      from: "2026-01-01",
      to: "2026-12-02",
      total: 12,
    });
    expect(audit).not.toHaveBeenCalled();
    expect(
      await run(
        "admin_report_details_list",
        { view: "partners", ...october, cursor: "nonsense" },
        {},
      ),
    ).toMatchObject({ ok: false, code: "invalid_cursor" });
  });

  it("admin_report_export returns the same file as the download and audits it as the agent's", async () => {
    const db = { marker: "service-role client" };
    const result = data(
      await run("admin_report_export", { view: "partners", ...october }, db),
    );
    expect(result).toMatchObject({
      view: "partners",
      from: "2026-10-01",
      to: "2026-10-31",
      rows: 4,
      filename: "ourmu-partners-2026-10-01-to-2026-10-31.csv",
    });
    const lines = (result.csv as string).split("\r\n");
    expect(lines[0]).toBe(
      "\uFEFFPartner,Status at period end,Active placements,Active principal (UGX),Share of active principal (%)",
    );
    expect(lines[1]).toBe("Legacy One,Active,2,4500000,62.1");
    expect(vi.mocked(loadReportData).mock.calls[0][0]).toBe(db);
    // The same event the route writes, marked as made by an agent.
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      actorId: ADMIN_ID,
      action: "report.exported",
      entityType: "report",
      requestId: "call-request",
      metadata: {
        view: "partners",
        from: "2026-10-01",
        to: "2026-10-31",
        rows: 4,
        channel: "mcp",
        client_id: CLIENT_ID,
      },
    });
    expect(requestId).not.toHaveBeenCalled();
  });

  it("refuses an export that cannot be returned, before recording it", async () => {
    const period = reportPeriod(october);
    const result = await exportReport(testContext("admin", { db: {} }), {
      view: "partners",
      period,
      maxCsvChars: 50,
    });
    expect(result).toMatchObject({ ok: false, code: "report_too_large" });
    expect(audit).not.toHaveBeenCalled();
    expect(
      await run(
        "admin_report_export",
        { view: "partners", from: "2026-10-31", to: "2026-10-01" },
        {},
      ),
    ).toMatchObject({ ok: false, code: "invalid_period" });
    expect(audit).not.toHaveBeenCalled();
  });
});
