import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/receipts/generate", () => ({ ensureReceiptPdf: vi.fn() }));

import { revalidatePath } from "next/cache";

import {
  depositSlipInput,
  depositSlipsInput,
  DEPOSIT_SLIP_MAX_BYTES,
  DEPOSIT_SLIP_MIME_TYPES,
  reserveDepositSlipInput,
  uploadDepositSlipInput,
} from "@/lib/commands/deposit-slips.input";
import { moveInvestmentInput } from "@/lib/commands/investment-accounts";
import {
  activateInvestment,
  agreementDocumentInput,
  cancelInvestment,
  cancelInvestmentInput,
  expireInvestment,
  requestInvestment,
  reserveInvestmentInput,
} from "@/lib/commands/investments";
import {
  issueInvestmentReceipt,
  issueReceiptInput,
  receiptDocumentInput,
} from "@/lib/commands/receipts";
import { SLIP_TYPES } from "@/lib/deposit-slip-validation";
import {
  MCP_DEPOSIT_SLIP_INLINE_MAX_BYTES,
  MCP_SIGNED_URL_SECONDS,
} from "@/lib/mcp/limits";
import { partnerInvestingToolMeta } from "@/lib/mcp/tools/partner-investing.meta";
import { toolNamed } from "@/lib/mcp/tools/registry";
import { ensureReceiptPdf } from "@/lib/receipts/generate";

import {
  ADMIN_ID,
  filtersOf,
  PARTNER_ID,
  recordingDb,
  testContext,
  type RecordedQuery,
} from "./helpers/mcp-session";

const ACCOUNT = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";
const ACCOUNT_2 = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a02";
const CYCLE = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a03";
const AGREEMENT = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a04";
const INVESTMENT = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a05";
const SLIP = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a06";
const REQUEST = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a07";
const HASH = "a".repeat(64);

const linkRequestId = vi.fn();
const call = {
  requestId: "call-request",
  tool: "t",
  confirmed: false,
  linkRequestId,
};

type Answer = { data?: unknown; error?: unknown };
type Storage = Record<string, (...args: unknown[]) => unknown>;

/**
 * A recording service-role client that answers each table and database
 * function from a map, with an optional storage stand-in.
 */
function fakeDb(
  options: {
    tables?: Record<string, unknown | ((query: RecordedQuery) => Answer)>;
    rpcs?: Record<string, Answer | ((args: unknown) => Answer)>;
    storage?: Storage;
  } = {},
) {
  const recorded = recordingDb((query) => {
    if ("rpc" in query) {
      const answer = options.rpcs?.[query.rpc];
      if (!answer) return { data: null, error: null };
      return typeof answer === "function" ? answer(query.args) : answer;
    }
    const answer = options.tables?.[query.table];
    if (typeof answer === "function")
      return (answer as (query: RecordedQuery) => Answer)(query);
    return { data: answer ?? null, error: null };
  });
  const stored: { method: string; bucket: string; args: unknown[] }[] = [];
  const storage = {
    from: (bucket: string) =>
      new Proxy(
        {},
        {
          get:
            (_, method: string) =>
            async (...args: unknown[]) => {
              stored.push({ method, bucket, args });
              const answer = options.storage?.[method];
              if (!answer) throw new Error(`storage.${method} not expected`);
              return answer(...args);
            },
        },
      ),
  };
  return { ...recorded, db: { ...recorded.db, storage }, stored };
}

const accounts: {
  id: string;
  name: string;
  is_default: boolean;
  archived_at: string | null;
}[] = [
  { id: ACCOUNT, name: "Main Account", is_default: true, archived_at: null },
  { id: ACCOUNT_2, name: "School fees", is_default: false, archived_at: null },
];

const openCycle = (hash = HASH) => ({
  id: CYCLE,
  name: "December 2026",
  projected_return_bps: 2500,
  maturity_date: "2027-06-30",
  closes_at: "2026-12-31T20:59:59Z",
  agreement_versions: {
    id: AGREEMENT,
    title: "Participation Agreement",
    version: "2026.2",
    content_hash: hash,
  },
});

function placement(overrides: Record<string, unknown> = {}) {
  return {
    id: INVESTMENT,
    account_id: ACCOUNT,
    alias: null,
    status: "active",
    record_origin: "portal",
    import_batch_id: null,
    principal_ugx: 1_000_000,
    projected_return_bps: 3000,
    projected_return_ugx: 300_000,
    projected_value_ugx: 1_300_000,
    maturity_date: "2027-06-30",
    requested_at: "2026-05-02T09:00:00Z",
    payout_basis: "projected",
    reported_return_ugx: null,
    reported_payout_ugx: null,
    offline_settlement_id: null,
    investment_cycles: {
      name: "May 2026",
      opens_at: "2026-05-01T00:00:00Z",
      closes_at: "2026-05-31T00:00:00Z",
      actual_return_bps: null,
      legacy_settlement: false,
    },
    investment_agreements: [{ id: AGREEMENT, pdf_status: "ready" }],
    bank_receipts: [],
    investment_receipts: null,
    maturity_instructions: null,
    ...overrides,
  };
}

const reserveInput = {
  accountId: ACCOUNT,
  cycleId: CYCLE,
  agreementVersionId: AGREEMENT,
  principalUgx: "500000",
  agreementAccepted: "yes" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("partner-investing tool metadata", () => {
  it("uses the commands' own schemas, so the form and the tool cannot drift", () => {
    const schemaOf = (name: string) => toolNamed(name)!.meta.inputSchema;
    expect(schemaOf("partner_reserve_investment")).toBe(reserveInvestmentInput);
    expect(schemaOf("partner_cancel_reservation")).toBe(cancelInvestmentInput);
    expect(schemaOf("partner_move_investment")).toBe(moveInvestmentInput);
    expect(schemaOf("partner_issue_receipt")).toBe(issueReceiptInput);
    expect(schemaOf("partner_get_receipt_document")).toBe(receiptDocumentInput);
    expect(schemaOf("admin_get_receipt_document")).toBe(receiptDocumentInput);
    expect(schemaOf("partner_get_agreement_document")).toBe(
      agreementDocumentInput,
    );
    expect(schemaOf("admin_get_agreement_document")).toBe(
      agreementDocumentInput,
    );
    expect(schemaOf("partner_list_deposit_slips")).toBe(depositSlipsInput);
    expect(schemaOf("admin_list_deposit_slips")).toBe(depositSlipsInput);
    for (const name of [
      "partner_view_deposit_slip",
      "partner_finalize_deposit_slip",
      "partner_remove_deposit_slip",
      "admin_view_deposit_slip",
    ])
      expect(schemaOf(name)).toBe(depositSlipInput);
    expect(schemaOf("partner_upload_deposit_slip")).toBe(uploadDepositSlipInput);
    expect(schemaOf("partner_reserve_deposit_slip_upload")).toBe(
      reserveDepositSlipInput,
    );
  });

  it("registers a handler for every declared tool, with the right role", () => {
    for (const meta of partnerInvestingToolMeta) {
      const tool = toolNamed(meta.name);
      expect(tool, meta.name).toBeDefined();
      expect(meta.role, meta.name).toBe(
        meta.name.startsWith("admin_") ? "admin" : "partner",
      );
    }
  });

  it("marks only the reservation as critical, and every link-bearing answer as sensitive", () => {
    expect(
      partnerInvestingToolMeta.filter((meta) => meta.critical).map((m) => m.name),
    ).toStrictEqual(["partner_reserve_investment"]);
    for (const name of [
      "partner_get_agreement_document",
      "partner_get_receipt_document",
      "partner_issue_receipt",
      "partner_view_deposit_slip",
      "partner_reserve_deposit_slip_upload",
      "admin_view_deposit_slip",
      "admin_get_receipt_document",
      "admin_get_agreement_document",
    ])
      expect(toolNamed(name)!.sensitiveResult, name).toBe(true);
  });

  it("keeps the typed phrases of the two administrator actions", () => {
    const activate = toolNamed("admin_activate_investment")!.meta.inputSchema;
    const base = {
      investmentId: INVESTMENT,
      bankReference: "REF-1",
      receivedAmountUgx: "500000",
      receivedDate: "2026-12-01",
    };
    expect(activate.safeParse(base).success).toBe(false);
    expect(
      activate.safeParse({ ...base, typedConfirmation: "activate" }).success,
    ).toBe(false);
    expect(
      activate.safeParse({ ...base, typedConfirmation: "ACTIVATE" }).success,
    ).toBe(true);
    const expire = toolNamed("admin_expire_reservation")!.meta.inputSchema;
    expect(expire.safeParse({ investmentId: INVESTMENT }).success).toBe(false);
    expect(
      expire.safeParse({ investmentId: INVESTMENT, typedConfirmation: "EXPIRE" })
        .success,
    ).toBe(true);
  });

  it("accepts the same deposit slip files as the page, up to the inline limit", () => {
    expect([...DEPOSIT_SLIP_MIME_TYPES]).toStrictEqual(SLIP_TYPES);
    expect(DEPOSIT_SLIP_MAX_BYTES).toBe(MCP_DEPOSIT_SLIP_INLINE_MAX_BYTES);
    expect(
      reserveDepositSlipInput.safeParse({
        investmentId: INVESTMENT,
        mime: "image/heic",
        bytes: 10,
      }).success,
    ).toBe(false);
    expect(
      reserveDepositSlipInput.safeParse({
        investmentId: INVESTMENT,
        mime: "image/png",
        bytes: DEPOSIT_SLIP_MAX_BYTES + 1,
      }).success,
    ).toBe(false);
  });
});

describe("requestInvestment (command, agent channel)", () => {
  it("records the acceptance with the agent's evidence and a new request id", async () => {
    const { db, rpcs } = fakeDb({
      rpcs: { request_account_investment: { data: INVESTMENT, error: null } },
    });
    const result = await requestInvestment(
      testContext("partner", { db, requestIds: [REQUEST] }),
      reserveInput,
    );
    expect(rpcs).toStrictEqual([
      {
        rpc: "request_account_investment",
        args: {
          p_account_id: ACCOUNT,
          p_investor_id: PARTNER_ID,
          p_cycle_id: CYCLE,
          p_principal_ugx: 500000,
          p_request_id: REQUEST,
          p_user_agent: "mcp/Test Agent test-client/1.0",
          p_ip_fingerprint: "\\xabcdef",
          p_expected_agreement_version_id: AGREEMENT,
        },
      },
    ]);
    expect(result).toMatchObject({
      ok: true,
      data: { investmentId: INVESTMENT, requestId: REQUEST },
    });
    expect(vi.mocked(revalidatePath).mock.calls).toStrictEqual([
      ["/dashboard"],
      ["/investments"],
    ]);
  });

  it("refuses an amount over the caller's own limit before reaching the database", async () => {
    const { db, rpcs } = fakeDb();
    const result = await requestInvestment(
      testContext("partner", { db }),
      { ...reserveInput, principalUgx: "50000001" },
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_reservation" });
    expect(rpcs).toStrictEqual([]);
    // A raised personal limit is honoured.
    expect(
      await requestInvestment(
        testContext("partner", {
          db,
          profile: { investment_limit_ugx: 60_000_000 },
        }),
        { ...reserveInput, principalUgx: "50000001" },
      ),
    ).toMatchObject({ ok: true });
  });

  it("gives an unrecognised database error only a reference, never its text", async () => {
    const { db } = fakeDb({
      rpcs: {
        request_account_investment: {
          data: null,
          error: { message: "relation secret_table does not exist" },
        },
      },
    });
    const result = await requestInvestment(
      testContext("partner", { db, requestIds: [REQUEST] }),
      reserveInput,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "reservation_not_created",
      reference: REQUEST,
    });
    expect(JSON.stringify(result)).not.toContain("secret_table");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("marks a serialization conflict as safe to retry", async () => {
    const { db } = fakeDb({
      rpcs: {
        request_account_investment: {
          data: null,
          error: { code: "40001", message: "could not serialize access" },
        },
      },
    });
    const result = await requestInvestment(
      testContext("partner", { db }),
      reserveInput,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "update_conflict",
      retryable: true,
    });
  });
});

describe("partner_reserve_investment", () => {
  const tool = () => toolNamed("partner_reserve_investment")!;
  const current = (hash = HASH, list = accounts) =>
    fakeDb({
      tables: { investment_accounts: list, investment_cycles: openCycle(hash) },
    }).db;

  it("names the amount, the person, the account, the cycle and the exact agreement in its summary", async () => {
    const preview = await tool().preview!(
      testContext("partner", { db: current() }),
      reserveInput,
    );
    if (!preview.ok) throw new Error(preview.message);
    for (const part of [
      "500,000",
      "Test Partner",
      "Main Account",
      "December 2026",
      "25%",
      "Participation Agreement",
      "2026.2",
      HASH,
    ])
      expect(preview.data.summary).toContain(part);
    expect(preview.data.revision).toBe(`${CYCLE}:${AGREEMENT}:2026.2:${HASH}`);
  });

  it("changes revision when the agreement text changes, so an old code is refused", async () => {
    const revisionFor = async (hash: string) => {
      const preview = await tool().preview!(
        testContext("partner", { db: current(hash) }),
        reserveInput,
      );
      if (!preview.ok) throw new Error(preview.message);
      return preview.data.revision;
    };
    expect(await revisionFor(HASH)).toBe(await revisionFor(HASH));
    expect(await revisionFor("b".repeat(64))).not.toBe(await revisionFor(HASH));
  });

  it("refuses before any code is sent when the cycle, the agreement or the account is not current", async () => {
    const previewOf = (input: Record<string, unknown>, db = current()) =>
      tool().preview!(testContext("partner", { db }), input);
    expect(
      await previewOf({ ...reserveInput, cycleId: ACCOUNT_2 }),
    ).toMatchObject({ ok: false, code: "cycle_changed" });
    expect(
      await previewOf({ ...reserveInput, agreementVersionId: ACCOUNT_2 }),
    ).toMatchObject({ ok: false, code: "agreement_changed" });
    expect(
      await previewOf({ ...reserveInput, accountId: INVESTMENT }),
    ).toMatchObject({ ok: false, code: "investment_account_unavailable" });
    expect(
      await previewOf(
        reserveInput,
        current(HASH, [{ ...accounts[0], archived_at: "2026-01-01" }]),
      ),
    ).toMatchObject({ ok: false, code: "investment_account_unavailable" });
    expect(
      await previewOf({ ...reserveInput, principalUgx: "1" }),
    ).toMatchObject({ ok: false, code: "invalid_reservation" });
  });

  it("shows no cycle to a partner whose KYC is not verified", async () => {
    const { db, queries } = fakeDb({
      tables: { investment_accounts: accounts, investment_cycles: openCycle() },
    });
    const preview = await tool().preview!(
      testContext("partner", { db, profile: { kyc_status: "pending" } }),
      reserveInput,
    );
    expect(preview).toMatchObject({ ok: false, code: "no_open_cycle" });
    expect(queries.map((query) => query.table)).toStrictEqual([
      "investment_accounts",
    ]);
  });

  it("reserves through the command and adds where to pay", async () => {
    const { db, rpcs } = fakeDb({
      tables: { bank_instructions: { bank_name: "Example Bank" } },
      rpcs: { request_account_investment: { data: INVESTMENT, error: null } },
    });
    const result = await tool().handler(
      testContext("partner", { db, confirmationConsumed: true }),
      reserveInput,
      { ...call, confirmed: true },
    );
    expect(rpcs).toHaveLength(1);
    expect(result).toMatchObject({
      ok: true,
      data: {
        investmentId: INVESTMENT,
        principalUgx: 500000,
        receivingBank: { bank_name: "Example Bank" },
      },
    });
  });
});

describe("reservation and activation commands", () => {
  it("cancelInvestment cancels only for the caller and reports a resolved reservation", async () => {
    const { db, rpcs } = fakeDb();
    expect(
      await cancelInvestment(
        testContext("partner", { db, requestIds: [REQUEST] }),
        { investmentId: INVESTMENT },
      ),
    ).toMatchObject({ ok: true, message: "Reservation cancelled." });
    expect(rpcs).toStrictEqual([
      {
        rpc: "cancel_investment",
        args: {
          p_investor_id: PARTNER_ID,
          p_investment_id: INVESTMENT,
          p_request_id: REQUEST,
        },
      },
    ]);

    const refused = fakeDb({
      rpcs: { cancel_investment: { data: null, error: { message: "boom" } } },
    });
    const result = await cancelInvestment(
      testContext("partner", { db: refused.db }),
      { investmentId: INVESTMENT },
    );
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("boom");
  });

  it("admin_activate_investment passes the typed phrase and the grant's two-factor state", async () => {
    const { db, rpcs } = fakeDb();
    const tool = toolNamed("admin_activate_investment")!;
    const input = tool.meta.inputSchema.parse({
      investmentId: INVESTMENT,
      bankReference: " REF-1 ",
      receivedAmountUgx: "500000",
      receivedDate: "2026-12-01",
      typedConfirmation: "ACTIVATE",
    });
    const result = await tool.handler(
      testContext("admin", { db, mfa: true, requestIds: [REQUEST] }),
      input,
      call,
    );
    expect(result).toMatchObject({ ok: true, message: "Investment activated." });
    expect(rpcs).toStrictEqual([
      {
        rpc: "activate_investment",
        args: {
          p_admin_id: ADMIN_ID,
          p_investment_id: INVESTMENT,
          p_bank_reference: "REF-1",
          p_received_amount_ugx: 500000,
          p_received_date: "2026-12-01",
          p_confirmation: "ACTIVATE",
          p_admin_aal2: true,
          p_request_id: REQUEST,
        },
      },
    ]);
  });

  it("activateInvestment hides an unrecognised database error behind a reference", async () => {
    const { db } = fakeDb({
      rpcs: {
        activate_investment: { data: null, error: { message: "pg internals" } },
      },
    });
    const result = await activateInvestment(
      testContext("admin", { db, requestIds: [REQUEST] }),
      {
        investmentId: INVESTMENT,
        bankReference: "REF-1",
        receivedAmountUgx: "500000",
        receivedDate: "2026-12-01",
        confirmation: "ACTIVATE",
      },
    );
    expect(result).toMatchObject({
      ok: false,
      code: "activation_not_completed",
      reference: REQUEST,
    });
    expect(JSON.stringify(result)).not.toContain("pg internals");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("expireInvestment sends EXPIRE itself and refreshes both sides", async () => {
    const { db, rpcs } = fakeDb();
    const result = await expireInvestment(
      testContext("admin", { db, mfa: false, requestIds: [REQUEST] }),
      { investmentId: INVESTMENT },
    );
    expect(result).toMatchObject({ ok: true, message: "Reservation expired." });
    expect(rpcs[0]).toStrictEqual({
      rpc: "expire_investment",
      args: {
        p_admin_id: ADMIN_ID,
        p_investment_id: INVESTMENT,
        p_confirmation: "EXPIRE",
        p_admin_aal2: false,
        p_request_id: REQUEST,
      },
    });
    expect(
      vi.mocked(revalidatePath).mock.calls.map(([path]) => path),
    ).toStrictEqual([
      "/admin/activations",
      "/admin/investments",
      "/admin",
      "/investments",
      `/investments/${INVESTMENT}`,
      "/dashboard",
    ]);
  });

  it("partner_move_investment links the move's own request id to the call", async () => {
    vi.stubEnv("INVESTMENT_ACCOUNT_MOVES_ENABLED", "true");
    const { db, rpcs } = fakeDb({
      rpcs: {
        move_investment_account: {
          data: { move_id: SLIP, replayed: false },
          error: null,
        },
      },
    });
    const input = {
      investmentId: INVESTMENT,
      fromAccountId: ACCOUNT,
      toAccountId: ACCOUNT_2,
      requestId: REQUEST,
    };
    const tool = toolNamed("partner_move_investment")!;
    const result = await tool.handler(testContext("partner", { db }), input, call);
    expect(result).toMatchObject({ ok: true, data: { moveId: SLIP } });
    expect(rpcs[0].args).toMatchObject({
      p_investor_id: PARTNER_ID,
      p_request_id: REQUEST,
    });
    expect(linkRequestId).toHaveBeenCalledWith(REQUEST);

    linkRequestId.mockClear();
    vi.stubEnv("INVESTMENT_ACCOUNT_MOVES_ENABLED", "false");
    expect(
      await tool.handler(testContext("partner", { db }), input, call),
    ).toMatchObject({ ok: false, code: "account_moves_unavailable" });
    expect(linkRequestId).not.toHaveBeenCalled();
  });
});

describe("portfolio and investment reads", () => {
  it("partner_get_portfolio totals reserved and active placements and names the open cycle", async () => {
    const { db, queries } = fakeDb({
      tables: {
        investment_accounts: accounts,
        investments: [
          placement(),
          placement({ id: SLIP, status: "reserved", principal_ugx: 500_000 }),
          placement({ id: REQUEST, status: "matured" }),
        ],
        investment_cycles: openCycle(),
        next_of_kin: { id: "kin" },
      },
    });
    const result = await toolNamed("partner_get_portfolio")!.handler(
      testContext("partner", { db }),
      {},
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        account: { id: null, name: "All accounts" },
        eligible_to_invest: true,
        summary: { principal_ugx: 1_500_000, active_count: 2, matured_count: 1 },
        current_opportunity: { cycle_name: "December 2026" },
        investment_count: 3,
      },
    });
    const investments = queries.find((query) => query.table === "investments")!;
    expect(filtersOf(investments)).toStrictEqual([
      ["eq", "investor_id", PARTNER_ID],
      ["in", "account_id", [ACCOUNT, ACCOUNT_2]],
      ["neq", "status", "cancelled"],
    ]);
  });

  it("refuses an account that is not the caller's", async () => {
    const { db, queries } = fakeDb({ tables: { investment_accounts: accounts } });
    for (const name of [
      "partner_get_portfolio",
      "partner_list_investments",
      "partner_get_investment_opportunity",
    ]) {
      expect(
        await toolNamed(name)!.handler(
          testContext("partner", { db }),
          { accountId: INVESTMENT },
          call,
        ),
        name,
      ).toMatchObject({ ok: false, code: "account_not_found" });
    }
    expect(new Set(queries.map((query) => query.table))).toStrictEqual(
      new Set(["investment_accounts"]),
    );
  });

  it("partner_list_investments pages through the list and refuses a bad cursor", async () => {
    const rows = [1, 2, 3].map((n) =>
      placement({ id: `${INVESTMENT.slice(0, -1)}${n}`, alias: `P${n}` }),
    );
    const db = () =>
      fakeDb({ tables: { investment_accounts: accounts, investments: rows } })
        .db;
    const tool = toolNamed("partner_list_investments")!;
    const first = await tool.handler(
      testContext("partner", { db: db() }),
      { limit: 2 },
      call,
    );
    if (!first.ok) throw new Error(first.message);
    const page = first.data as {
      items: { title: string; account_name: string }[];
      next_cursor?: string | null;
      nextCursor?: string | null;
      total: number;
    };
    expect(page.items.map((item) => item.title)).toStrictEqual(["P1", "P2"]);
    expect(page.items[0].account_name).toBe("Main Account");
    expect(page.total).toBe(3);
    const cursor = page.next_cursor ?? page.nextCursor;
    expect(cursor).toBeTruthy();
    const second = await tool.handler(
      testContext("partner", { db: db() }),
      { limit: 2, cursor },
      call,
    );
    if (!second.ok) throw new Error(second.message);
    expect(
      (second.data as typeof page).items.map((item) => item.title),
    ).toStrictEqual(["P3"]);
    expect(
      await tool.handler(
        testContext("partner", { db: db() }),
        { cursor: "not-a-cursor" },
        call,
      ),
    ).toMatchObject({ ok: false, code: "invalid_cursor" });
  });

  it("leaves out finished investments when includePast is false", async () => {
    const { db } = fakeDb({
      tables: {
        investment_accounts: accounts,
        investments: [
          placement({ alias: "Open" }),
          placement({ id: SLIP, alias: "Gone", status: "expired" }),
        ],
      },
    });
    const result = await toolNamed("partner_list_investments")!.handler(
      testContext("partner", { db }),
      { includePast: false },
      call,
    );
    if (!result.ok) throw new Error(result.message);
    expect(
      (result.data as { items: { title: string }[] }).items.map(
        (item) => item.title,
      ),
    ).toStrictEqual(["Open"]);
  });

  it("hides an imported record until its import batch is accepted, as the pages do", async () => {
    const imported = placement({
      record_origin: "legacy_import",
      import_batch_id: "batch-1",
    });
    const read = async (acceptedBatches: { id: string }[]) => {
      const { db, queries } = fakeDb({
        tables: {
          investment_accounts: accounts,
          investments: (query: RecordedQuery) => ({
            data: query.calls.some((entry) => entry.method === "maybeSingle")
              ? imported
              : [imported],
          }),
          import_batches: acceptedBatches,
          investment_account_moves: [],
        },
      });
      const list = await toolNamed("partner_list_investments")!.handler(
        testContext("partner", { db }),
        {},
        call,
      );
      const one = await toolNamed("partner_get_investment")!.handler(
        testContext("partner", { db }),
        { investmentId: INVESTMENT },
        call,
      );
      return { list, one, queries };
    };
    const hidden = await read([]);
    expect(hidden.list).toMatchObject({ ok: true, data: { total: 0 } });
    expect(hidden.one).toMatchObject({ ok: false, code: "investment_not_found" });
    const batches = hidden.queries.find(
      (query) => query.table === "import_batches",
    )!;
    expect(filtersOf(batches)).toStrictEqual([
      ["in", "id", ["batch-1"]],
      ["eq", "status", "accepted"],
    ]);
    const shown = await read([{ id: "batch-1" }]);
    expect(shown.list).toMatchObject({ ok: true, data: { total: 1 } });
    expect(shown.one).toMatchObject({ ok: true });
  });

  it("partner_get_investment returns the record with its open actions and no internal columns", async () => {
    vi.stubEnv("INVESTMENT_ACCOUNT_MOVES_ENABLED", "true");
    const { db, queries } = fakeDb({
      tables: {
        investment_accounts: accounts,
        investments: placement({
          investment_receipts: {
            id: SLIP,
            receipt_number: "R-0001",
            pdf_status: "ready",
            source: "activation",
            transaction_date: "2026-05-03",
          },
        }),
        investment_account_moves: [
          {
            id: "m1",
            from_account_id: ACCOUNT_2,
            to_account_id: ACCOUNT,
            moved_at: "2026-06-01T00:00:00Z",
          },
        ],
      },
    });
    const result = await toolNamed("partner_get_investment")!.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT },
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        investment_id: INVESTMENT,
        status: "active",
        account: { id: ACCOUNT, name: "Main Account" },
        principal_ugx: 1_000_000,
        agreement: { id: AGREEMENT, pdf_ready: true },
        receipt: { id: SLIP, receipt_number: "R-0001" },
        actions: {
          cancel_reservation: false,
          issue_receipt: true,
          choose_maturity: false,
          move_to_accounts: [{ id: ACCOUNT_2, name: "School fees" }],
        },
        account_moves: [
          { from_account: "School fees", to_account: "Main Account" },
        ],
        maturity: null,
      },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain("import_batch_id");
    expect(text).not.toContain("record_origin");
    const read = queries.find((query) => query.table === "investments")!;
    expect(filtersOf(read)).toStrictEqual([
      ["eq", "id", INVESTMENT],
      ["eq", "investor_id", PARTNER_ID],
    ]);
  });

  it("partner_get_investment_opportunity gives the reason, and no cycle or bank details, to someone who cannot invest", async () => {
    const tables = {
      investment_accounts: accounts,
      investment_cycles: openCycle(),
      next_of_kin: { id: "kin" },
      bank_instructions: { bank_name: "Example Bank", account_number: "100" },
    };
    const tool = toolNamed("partner_get_investment_opportunity")!;

    const ready = await tool.handler(
      testContext("partner", { db: fakeDb({ tables }).db }),
      { accountId: ACCOUNT },
      call,
    );
    expect(ready).toMatchObject({
      ok: true,
      data: {
        can_reserve: true,
        blocked_reason: null,
        account: { id: ACCOUNT },
        cycle: { id: CYCLE, projected_return_percent: 25 },
        agreement: { id: AGREEMENT, version: "2026.2", content_hash: HASH },
        receiving_bank: { bank_name: "Example Bank" },
      },
    });

    const unverified = fakeDb({ tables });
    const blocked = await tool.handler(
      testContext("partner", {
        db: unverified.db,
        profile: { kyc_status: "pending" },
      }),
      {},
      call,
    );
    expect(blocked).toMatchObject({
      ok: true,
      data: { can_reserve: false, cycle: null, receiving_bank: null },
    });
    expect(unverified.queries.map((query) => query.table).sort()).toStrictEqual([
      "investment_accounts",
      "next_of_kin",
    ]);

    const noKin = await tool.handler(
      testContext("partner", {
        db: fakeDb({ tables: { ...tables, next_of_kin: null } }).db,
      }),
      {},
      call,
    );
    expect(noKin).toMatchObject({
      ok: true,
      data: {
        can_reserve: false,
        blocked_reason: { code: "next_of_kin_required" },
        cycle: null,
        agreement: null,
        receiving_bank: null,
      },
    });
  });

  it("partner_get_participation_agreement reads only published text and fills in the cycle's rate", async () => {
    const tables = {
      agreement_versions: {
        title: "Participation Agreement",
        version: "2026.2",
        template_markdown: "# Terms",
      },
      investment_cycles: { projected_return_bps: 2500 },
    };
    const tool = toolNamed("partner_get_participation_agreement")!;
    const { db, queries } = fakeDb({ tables });
    const result = await tool.handler(
      testContext("partner", { db }),
      { agreementVersionId: AGREEMENT, cycleId: CYCLE },
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: { title: "Participation Agreement", version: "2026.2" },
    });
    expect(filtersOf(queries[0])).toContainEqual([
      "eq",
      "is_legally_approved",
      true,
    ]);
    expect(filtersOf(queries[1])).toStrictEqual([
      ["eq", "id", CYCLE],
      ["eq", "agreement_version_id", AGREEMENT],
    ]);

    const unverified = fakeDb({ tables });
    expect(
      await tool.handler(
        testContext("partner", {
          db: unverified.db,
          profile: { kyc_status: "pending" },
        }),
        { agreementVersionId: AGREEMENT },
        call,
      ),
    ).toMatchObject({ ok: false, code: "agreement_not_found" });
    expect(unverified.queries).toStrictEqual([]);
  });
});

describe("documents", () => {
  const signing = {
    createSignedUrl: () => ({
      data: { signedUrl: "https://storage.test/signed?token=secret" },
      error: null,
    }),
  };

  it("partner document tools sign a five-minute link to the caller's own PDF only", async () => {
    for (const [name, table, key, bucket] of [
      ["partner_get_agreement_document", "investment_agreements", "agreementId", "agreements"],
      ["partner_get_receipt_document", "investment_receipts", "receiptId", "receipts"],
    ] as const) {
      const { db, queries, stored } = fakeDb({
        tables: { [table]: { pdf_path: "a/b.pdf", pdf_status: "ready" } },
        storage: signing,
      });
      const tool = toolNamed(name)!;
      const result = await tool.handler(
        testContext("partner", { db }),
        { [key]: SLIP },
        call,
      );
      if (!result.ok) throw new Error(result.message);
      expect(filtersOf(queries[0])).toStrictEqual([
        ["eq", "id", SLIP],
        ["eq", "investor_id", PARTNER_ID],
      ]);
      expect(stored).toStrictEqual([
        {
          method: "createSignedUrl",
          bucket,
          args: ["a/b.pdf", MCP_SIGNED_URL_SECONDS],
        },
      ]);
      expect(MCP_SIGNED_URL_SECONDS).toBe(300);
      expect(tool.links!(result.data)).toStrictEqual([
        {
          uri: "https://storage.test/signed?token=secret",
          name: expect.stringContaining("PDF"),
          mimeType: "application/pdf",
        },
      ]);
      expect(result.message).not.toContain("token");

      const pending = fakeDb({
        tables: { [table]: { pdf_path: null, pdf_status: "pending" } },
        storage: signing,
      });
      expect(
        await tool.handler(
          testContext("partner", { db: pending.db }),
          { [key]: SLIP },
          call,
        ),
      ).toMatchObject({ ok: false });
      expect(pending.stored).toStrictEqual([]);
    }
  });

  it("admin document tools read any owner's PDF and never create one", async () => {
    const agreement = fakeDb({
      tables: {
        investment_agreements: { pdf_path: "a/b.pdf", pdf_status: "ready" },
      },
      storage: signing,
    });
    expect(
      await toolNamed("admin_get_agreement_document")!.handler(
        testContext("admin", { db: agreement.db }),
        { agreementId: SLIP },
        call,
      ),
    ).toMatchObject({ ok: true });
    expect(filtersOf(agreement.queries[0])).toStrictEqual([["eq", "id", SLIP]]);

    const receipt = fakeDb({
      tables: {
        investment_receipts: {
          pdf_path: "r/1.pdf",
          pdf_status: "ready",
          receipt_number: "R-0001",
        },
      },
      storage: signing,
    });
    expect(
      await toolNamed("admin_get_receipt_document")!.handler(
        testContext("admin", { db: receipt.db }),
        { receiptId: SLIP },
        call,
      ),
    ).toMatchObject({ ok: true, data: { receiptNumber: "R-0001" } });
    expect(receipt.stored[0].args).toStrictEqual([
      "r/1.pdf",
      300,
      { download: "R-0001.pdf" },
    ]);
    expect(ensureReceiptPdf).not.toHaveBeenCalled();

    const missing = fakeDb({
      tables: {
        investment_receipts: { pdf_path: null, pdf_status: "pending" },
      },
      storage: signing,
    });
    expect(
      await toolNamed("admin_get_receipt_document")!.handler(
        testContext("admin", { db: missing.db }),
        { receiptId: SLIP },
        call,
      ),
    ).toMatchObject({ ok: false, code: "receipt_not_prepared" });
  });

  it("issueInvestmentReceipt mints through the database gate for the caller only", async () => {
    vi.mocked(ensureReceiptPdf).mockResolvedValue({
      id: SLIP,
      receipt_number: "R-0002",
      pdf_path: "r/2.pdf",
    } as Awaited<ReturnType<typeof ensureReceiptPdf>>);
    const { db, rpcs, queries, stored } = fakeDb({
      rpcs: { ensure_investment_receipt: { data: SLIP, error: null } },
      tables: { investment_receipts: { id: SLIP, receipt_number: "R-0002" } },
      storage: signing,
    });
    const result = await issueInvestmentReceipt(
      testContext("partner", { db }),
      { investmentId: INVESTMENT },
      { seconds: 300 },
    );
    expect(result).toMatchObject({
      ok: true,
      data: { receiptId: SLIP, receiptNumber: "R-0002" },
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "ensure_investment_receipt",
        args: { p_investor_id: PARTNER_ID, p_investment_id: INVESTMENT },
      },
    ]);
    expect(filtersOf(queries[0])).toStrictEqual([
      ["eq", "id", SLIP],
      ["eq", "investment_id", INVESTMENT],
      ["eq", "investor_id", PARTNER_ID],
    ]);
    expect(stored[0].args).toStrictEqual([
      "r/2.pdf",
      300,
      { download: "R-0002.pdf" },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith(`/investments/${INVESTMENT}`);

    const refused = fakeDb({
      rpcs: {
        ensure_investment_receipt: { data: null, error: { message: "x" } },
      },
    });
    expect(
      await issueInvestmentReceipt(testContext("partner", { db: refused.db }), {
        investmentId: INVESTMENT,
      }),
    ).toMatchObject({ ok: false, code: "receipt_not_prepared" });
  });
});

describe("deposit slips", () => {
  const reservation = {
    id: INVESTMENT,
    status: "reserved",
    investor_id: PARTNER_ID,
    record_origin: "portal",
  };
  const slip = {
    id: SLIP,
    investment_id: INVESTMENT,
    investor_id: PARTNER_ID,
    path: `${PARTNER_ID}/${INVESTMENT}/${SLIP}`,
    mime: "image/png",
    bytes: 0,
    state: "ready",
    created_at: "2026-12-01T00:00:00Z",
    expires_at: "2027-01-01T00:00:00Z",
  };
  const png = () =>
    sharp({
      create: { width: 4, height: 4, channels: 3, background: "#fff" },
    })
      .png()
      .toBuffer();

  it("lists slips without storage paths or owner ids", async () => {
    vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "true");
    const { db, queries } = fakeDb({
      tables: { investments: reservation, deposit_slips: [slip] },
    });
    const result = await toolNamed("partner_list_deposit_slips")!.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT },
      call,
    );
    expect(result).toStrictEqual({
      ok: true,
      message: "1 of 3 deposit slips attached.",
      data: {
        slips: [
          {
            id: SLIP,
            mime: "image/png",
            bytes: 0,
            created_at: slip.created_at,
            expires_at: slip.expires_at,
          },
        ],
        uploads_enabled: true,
      },
    });
    expect(filtersOf(queries[0])).toStrictEqual([
      ["eq", "id", INVESTMENT],
      ["eq", "investor_id", PARTNER_ID],
    ]);
  });

  it("refuses a reservation that is not the caller's pending portal one, for every partner slip tool", async () => {
    const png64 = (await png()).toString("base64");
    const inputs: Record<string, Record<string, unknown>> = {
      partner_list_deposit_slips: { investmentId: INVESTMENT },
      partner_view_deposit_slip: { investmentId: INVESTMENT, slipId: SLIP },
      partner_finalize_deposit_slip: { investmentId: INVESTMENT, slipId: SLIP },
      partner_remove_deposit_slip: { investmentId: INVESTMENT, slipId: SLIP },
      partner_reserve_deposit_slip_upload: {
        investmentId: INVESTMENT,
        mime: "image/png",
        bytes: 10,
      },
      partner_upload_deposit_slip: {
        investmentId: INVESTMENT,
        mime: "image/png",
        contentBase64: png64,
      },
    };
    for (const [name, input] of Object.entries(inputs)) {
      for (const found of [null, { ...reservation, status: "active" }]) {
        const { db, queries, rpcs, stored } = fakeDb({
          tables: { investments: found },
        });
        expect(
          await toolNamed(name)!.handler(
            testContext("partner", { db }),
            input,
            call,
          ),
          name,
        ).toMatchObject({ ok: false, code: "reservation_unavailable" });
        expect(queries.map((query) => query.table), name).toStrictEqual([
          "investments",
        ]);
        expect(rpcs).toStrictEqual([]);
        expect(stored).toStrictEqual([]);
      }
    }
  });

  it("the administrator tools read any partner's reservation; the partner tools never do", async () => {
    const tables = {
      investments: { ...reservation, investor_id: "someone-else" },
      deposit_slips: [slip],
    };
    const admin = fakeDb({ tables });
    expect(
      await toolNamed("admin_list_deposit_slips")!.handler(
        testContext("admin", { db: admin.db }),
        { investmentId: INVESTMENT },
        call,
      ),
    ).toMatchObject({ ok: true, data: { slips: [{ id: SLIP }] } });
    expect(filtersOf(admin.queries[0])).toStrictEqual([["eq", "id", INVESTMENT]]);

    // An administrator using the partner tool is held to their own records.
    const asPartner = fakeDb({ tables });
    expect(
      await toolNamed("partner_list_deposit_slips")!.handler(
        testContext("partner", { db: asPartner.db, role: "admin" }),
        { investmentId: INVESTMENT },
        call,
      ),
    ).toMatchObject({ ok: false, code: "reservation_unavailable" });
    expect(filtersOf(asPartner.queries[0])).toContainEqual([
      "eq",
      "investor_id",
      ADMIN_ID,
    ]);
  });

  it("uploads inline: checks the bytes, reserves, stores once, then finalizes through the same gate", async () => {
    vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "true");
    const bytes = await png();
    const uploading = { ...slip, state: "uploading", bytes: bytes.length };
    const { db, rpcs, stored, queries } = fakeDb({
      tables: { investments: reservation, deposit_slips: uploading },
      rpcs: {
        reserve_deposit_slip: { data: uploading, error: null },
        finalize_deposit_slip: { data: true, error: null },
      },
      storage: {
        upload: () => ({ data: {}, error: null }),
        download: () => ({ data: new Blob([new Uint8Array(bytes)]), error: null }),
      },
    });
    const result = await toolNamed("partner_upload_deposit_slip")!.handler(
      testContext("partner", { db }),
      {
        investmentId: INVESTMENT,
        mime: "image/png",
        contentBase64: bytes.toString("base64"),
      },
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: { slipId: SLIP, mime: "image/png", bytes: bytes.length },
    });
    expect(rpcs.map((entry) => entry.rpc)).toStrictEqual([
      "reserve_deposit_slip",
      "finalize_deposit_slip",
    ]);
    expect(rpcs[0].args).toMatchObject({
      p_investor: PARTNER_ID,
      p_investment: INVESTMENT,
      p_mime: "image/png",
      p_bytes: bytes.length,
    });
    expect(rpcs[1].args).toStrictEqual({ p_id: SLIP, p_investor: PARTNER_ID });
    expect(stored.map((entry) => entry.method)).toStrictEqual([
      "upload",
      "download",
    ]);
    expect(stored[0].args[0]).toBe(slip.path);
    expect(stored[0].args[2]).toStrictEqual({
      contentType: "image/png",
      upsert: false,
    });
    expect(JSON.stringify(result)).not.toContain(slip.path);
    const finalizeRead = queries.filter(
      (query) => query.table === "deposit_slips",
    )[0];
    expect(filtersOf(finalizeRead)).toContainEqual([
      "eq",
      "investor_id",
      PARTNER_ID,
    ]);
  });

  it("stores nothing when the bytes are not the file they claim to be", async () => {
    vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "true");
    const { db, rpcs, stored, queries } = fakeDb({
      tables: { investments: reservation },
    });
    const result = await toolNamed("partner_upload_deposit_slip")!.handler(
      testContext("partner", { db }),
      {
        investmentId: INVESTMENT,
        mime: "image/png",
        contentBase64: Buffer.from("not an image").toString("base64"),
      },
      call,
    );
    expect(result).toMatchObject({ ok: false, code: "deposit_slip_not_saved" });
    expect(rpcs).toStrictEqual([]);
    expect(stored).toStrictEqual([]);
    expect(queries).toStrictEqual([]);
  });

  it("discards a file sent to an upload URL when it fails the finalize gate", async () => {
    const uploading = { ...slip, state: "uploading", bytes: 12 };
    const { db, rpcs, queries } = fakeDb({
      tables: { investments: reservation, deposit_slips: uploading },
      storage: {
        download: () => ({
          data: new Blob([Buffer.from("not an image")]),
          error: null,
        }),
      },
    });
    const result = await toolNamed("partner_finalize_deposit_slip")!.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT, slipId: SLIP },
      call,
    );
    expect(result).toMatchObject({ ok: false, code: "deposit_slip_not_saved" });
    expect(rpcs).toStrictEqual([]);
    const discard = queries.at(-1)!;
    expect(discard.calls[0]).toStrictEqual({
      method: "update",
      args: [{ state: "deleting" }],
    });
    expect(filtersOf(discard)).toContainEqual(["eq", "state", "uploading"]);
    expect(filtersOf(discard)).toContainEqual([
      "eq",
      "investor_id",
      PARTNER_ID,
    ]);
  });

  it.each([
    ["storage answers with an error", { download: { data: null, error: { message: "timeout" } } }],
    ["the finalize answer is lost", { finalize: { data: null, error: { message: "timeout" } } }],
  ] as const)("keeps the upload for another try when %s", async (_, failure) => {
    const bytes = await png();
    const { db, queries } = fakeDb({
      tables: {
        investments: reservation,
        deposit_slips: { ...slip, state: "uploading", bytes: bytes.length },
      },
      rpcs: {
        finalize_deposit_slip:
          "finalize" in failure ? failure.finalize : { data: true, error: null },
      },
      storage: {
        download: () =>
          "download" in failure
            ? failure.download
            : { data: new Blob([new Uint8Array(bytes)]), error: null },
      },
    });
    const result = await toolNamed("partner_finalize_deposit_slip")!.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT, slipId: SLIP },
      call,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "deposit_slip_not_checked",
      retryable: true,
    });
    expect(
      queries.flatMap((query) => query.calls).some((entry) => entry.method === "update"),
    ).toBe(false);
  });

  it("discards the upload when the database says the reservation has closed", async () => {
    const bytes = await png();
    const { db, queries } = fakeDb({
      tables: {
        investments: reservation,
        deposit_slips: { ...slip, state: "uploading", bytes: bytes.length },
      },
      rpcs: { finalize_deposit_slip: { data: false, error: null } },
      storage: {
        download: () => ({ data: new Blob([new Uint8Array(bytes)]), error: null }),
      },
    });
    const result = await toolNamed("partner_finalize_deposit_slip")!.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT, slipId: SLIP },
      call,
    );
    expect(result).toMatchObject({ ok: false, code: "deposit_slip_not_saved" });
    expect(queries.at(-1)!.calls[0]).toStrictEqual({
      method: "update",
      args: [{ state: "deleting" }],
    });
  });

  it.each(["investments", "deposit_slips"])(
    "names the stored slip when the %s read fails after an inline upload",
    async (failing) => {
      vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "true");
      const bytes = await png();
      const uploading = { ...slip, state: "uploading", bytes: bytes.length };
      let stored = false;
      const row = (table: string, data: unknown) => () =>
        stored && table === failing
          ? { data: null, error: { code: "", message: "fetch failed" } }
          : { data, error: null };
      const { db, queries } = fakeDb({
        tables: {
          investments: row("investments", reservation),
          deposit_slips: row("deposit_slips", uploading),
        },
        rpcs: { reserve_deposit_slip: { data: uploading, error: null } },
        storage: {
          upload: () => {
            stored = true;
            return { data: {}, error: null };
          },
        },
      });
      const result = await toolNamed("partner_upload_deposit_slip")!.handler(
        testContext("partner", { db }),
        {
          investmentId: INVESTMENT,
          mime: "image/png",
          contentBase64: bytes.toString("base64"),
        },
        call,
      );
      expect(result).toMatchObject({
        ok: false,
        code: "deposit_slip_not_checked",
      });
      expect(result.message).toContain(SLIP);
      expect(
        queries
          .flatMap((query) => query.calls)
          .some((entry) => entry.method === "update"),
      ).toBe(false);
    },
  );

  it("names the stored slip when an inline upload could not be checked yet", async () => {
    vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "true");
    const bytes = await png();
    const uploading = { ...slip, state: "uploading", bytes: bytes.length };
    const { db } = fakeDb({
      tables: { investments: reservation, deposit_slips: uploading },
      rpcs: { reserve_deposit_slip: { data: uploading, error: null } },
      storage: {
        upload: () => ({ data: {}, error: null }),
        download: () => ({ data: null, error: { message: "timeout" } }),
      },
    });
    const result = await toolNamed("partner_upload_deposit_slip")!.handler(
      testContext("partner", { db }),
      {
        investmentId: INVESTMENT,
        mime: "image/png",
        contentBase64: bytes.toString("base64"),
      },
      call,
    );
    // Not retryable: the same call again would store a second copy.
    expect(result).toMatchObject({ ok: false, code: "deposit_slip_not_checked" });
    expect(result).not.toHaveProperty("retryable");
    expect(result.message).toContain(SLIP);
  });

  it("returns success for a retry after the slip is ready without reading the file again", async () => {
    const { db, rpcs, stored } = fakeDb({
      tables: {
        investments: reservation,
        deposit_slips: {
          ...slip,
          state: "ready",
          expires_at: new Date(Date.now() + 60000).toISOString(),
        },
      },
    });
    const result = await toolNamed("partner_finalize_deposit_slip")!.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT, slipId: SLIP },
      call,
    );
    expect(result).toMatchObject({ ok: true, data: { slipId: SLIP } });
    expect(rpcs).toStrictEqual([]);
    expect(stored).toStrictEqual([]);
  });

  it("returns a one-time upload URL that cannot replace a stored file", async () => {
    vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "true");
    const { db, stored } = fakeDb({
      tables: { investments: reservation },
      rpcs: { reserve_deposit_slip: { data: slip, error: null } },
      storage: {
        createSignedUploadUrl: () => ({
          data: { signedUrl: "https://storage.test/upload?token=secret" },
          error: null,
        }),
      },
    });
    const tool = toolNamed("partner_reserve_deposit_slip_upload")!;
    const result = await tool.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT, mime: "image/png", bytes: 100 },
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        slipId: SLIP,
        uploadUrl: "https://storage.test/upload?token=secret",
      },
    });
    expect(result.message).not.toContain("token");
    expect(stored).toStrictEqual([
      {
        method: "createSignedUploadUrl",
        bucket: "deposit-slips",
        args: [slip.path, { upsert: false }],
      },
    ]);
  });

  it("says so when uploads are switched off", async () => {
    vi.stubEnv("DEPOSIT_SLIPS_ENABLED", "false");
    const { db, rpcs } = fakeDb({ tables: { investments: reservation } });
    expect(
      await toolNamed("partner_reserve_deposit_slip_upload")!.handler(
        testContext("partner", { db }),
        { investmentId: INVESTMENT, mime: "image/png", bytes: 100 },
        call,
      ),
    ).toMatchObject({ ok: false, code: "uploads_unavailable" });
    expect(rpcs).toStrictEqual([]);
  });

  it("opens a slip with a five-minute link and removes only the caller's own", async () => {
    const { db, stored, queries } = fakeDb({
      tables: {
        investments: reservation,
        deposit_slips: { path: slip.path, mime: "image/png" },
      },
      storage: {
        createSignedUrl: () => ({
          data: { signedUrl: "https://storage.test/slip?token=secret" },
          error: null,
        }),
      },
    });
    const view = toolNamed("partner_view_deposit_slip")!;
    const opened = await view.handler(
      testContext("partner", { db }),
      { investmentId: INVESTMENT, slipId: SLIP },
      call,
    );
    if (!opened.ok) throw new Error(opened.message);
    expect(stored[0].args).toStrictEqual([slip.path, 300]);
    expect(view.links!(opened.data)).toStrictEqual([
      {
        uri: "https://storage.test/slip?token=secret",
        name: "Deposit slip",
        mimeType: "image/png",
      },
    ]);
    expect(filtersOf(queries[1])).toContainEqual([
      "eq",
      "investor_id",
      PARTNER_ID,
    ]);

    const removal = fakeDb({ tables: { investments: reservation } });
    expect(
      await toolNamed("partner_remove_deposit_slip")!.handler(
        testContext("partner", { db: removal.db }),
        { investmentId: INVESTMENT, slipId: SLIP },
        call,
      ),
    ).toMatchObject({ ok: true, data: { slipId: SLIP } });
    expect(removal.queries[1].calls[0]).toStrictEqual({
      method: "update",
      args: [{ state: "deleting" }],
    });
    expect(filtersOf(removal.queries[1])).toStrictEqual([
      ["eq", "id", SLIP],
      ["eq", "investment_id", INVESTMENT],
      ["eq", "investor_id", PARTNER_ID],
    ]);
  });
});
