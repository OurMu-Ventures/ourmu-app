import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: vi.fn((url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("@/lib/auth", () => ({
  requireAdmin: vi.fn(),
  requireInvestor: vi.fn(),
}));
vi.mock("@/lib/db", () => ({
  audit: vi.fn(),
  requestId: vi.fn(),
  toBytea: (value: Buffer) => `\\x${value.toString("hex")}`,
  publicError: (error: { message?: string } | null, fallback: string) =>
    error?.message?.includes("next of kin") ? error.message : fallback,
}));
vi.mock("@/lib/security/crypto", () => ({
  fingerprintRequestValue: (context: string, value: string) =>
    Buffer.from(`${context}:${value}`),
  encryptPayoutReference: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/mcp/store", () => ({
  listGrants: vi.fn(),
  revokeGrants: vi.fn(),
}));

import { resolveClosure, saveBankInstructions } from "@/actions/admin";
import { acceptStandingTerms, revokeStandingTerms } from "@/actions/maturity";
import { requireAdmin, requireInvestor } from "@/lib/auth";
import {
  bankInstructionsInput,
  closureResolutionInput,
  saveBankInstructions as saveBankInstructionsCommand,
} from "@/lib/commands/admin";
import { depositAllocationInput } from "@/lib/commands/bank-deposits";
import { investmentAccountInput } from "@/lib/commands/investment-accounts";
import {
  renameInvestment as renameInvestmentCommand,
  renameInvestmentInput,
} from "@/lib/commands/investments";
import {
  acceptStandingTerms as acceptStandingTermsCommand,
  standingTermsInput,
} from "@/lib/commands/maturity";
import { audit, requestId } from "@/lib/db";
import { MCP_CONFIRMATION_SUMMARY_MAX_CHARS } from "@/lib/mcp/limits";
import { toolNamed } from "@/lib/mcp/tools/registry";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";

import {
  ADMIN_ID,
  CLIENT_ID,
  filtersOf,
  PARTNER_ID,
  recordingDb,
  testContext,
} from "./helpers/mcp-session";

const initial = { ok: false, message: "" };
const UUID = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";
const linkRequestId = vi.fn();
const call = {
  requestId: "call-request",
  tool: "t",
  confirmed: false,
  linkRequestId,
};

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

function useDb(db: unknown) {
  vi.mocked(createAdminClient).mockReturnValue(
    db as ReturnType<typeof createAdminClient>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireAdmin).mockResolvedValue({ id: "admin-1" } as Awaited<
    ReturnType<typeof requireAdmin>
  >);
  vi.mocked(requireInvestor).mockResolvedValue({ id: "partner-1" } as Awaited<
    ReturnType<typeof requireInvestor>
  >);
  vi.mocked(requestId).mockReturnValue(
    "request-1" as ReturnType<typeof requestId>,
  );
  vi.mocked(headers).mockResolvedValue(
    new Headers({
      "x-forwarded-for": "203.0.113.7, 10.0.0.1",
      "user-agent": "Browser/1.0",
    }) as unknown as Awaited<ReturnType<typeof headers>>,
  );
});

// ---------------------------------------------------------------------------
// Server Actions that had no test before they became thin wrappers. These pin
// the behaviour the forms rely on.
// ---------------------------------------------------------------------------

describe("saveBankInstructions (Server Action)", () => {
  const fields = {
    bankName: "  New Bank ",
    accountName: "OURMU Ventures",
    accountNumber: "222",
    instructions: "Use your name as the reference.",
    branch: " ",
    swiftCode: "NEWBUGKA",
  };

  it("asks for every required field before touching the database", async () => {
    expect(
      await saveBankInstructions(
        initial,
        form({ ...fields, accountNumber: "  " }),
      ),
    ).toStrictEqual({
      ok: false,
      message: "Complete all required bank fields.",
    });
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("retires the active instructions, activates the new ones and audits it", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && query.calls.some((item) => item.method === "insert")
        ? { data: { id: "bank-2" }, error: null }
        : { data: null, error: null },
    );
    useDb(db);
    expect(await saveBankInstructions(initial, form(fields))).toStrictEqual({
      ok: true,
      message: "Receiving bank instructions updated.",
    });
    expect(createAdminClient).toHaveBeenCalledTimes(1);
    expect(queries[0].calls).toStrictEqual([
      { method: "update", args: [{ is_active: false }] },
      { method: "eq", args: ["is_active", true] },
    ]);
    expect(queries[1].calls[0]).toStrictEqual({
      method: "insert",
      args: [
        {
          bank_name: "New Bank",
          account_name: "OURMU Ventures",
          account_number: "222",
          branch: null,
          swift_code: "NEWBUGKA",
          instructions: "Use your name as the reference.",
          is_active: true,
          created_by: "admin-1",
        },
      ],
    });
    // Exactly the audit row the action wrote before: no agent marker on the web.
    expect(audit).toHaveBeenCalledWith({
      actorId: "admin-1",
      action: "bank_instructions.activated",
      entityType: "bank_instructions",
      entityId: "bank-2",
      requestId: "request-1",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/settings");
  });

  it("reports a failed activation without auditing", async () => {
    useDb(recordingDb(() => ({ data: null, error: { message: "x" } })).db);
    expect(await saveBankInstructions(initial, form(fields))).toStrictEqual({
      ok: false,
      message: "Bank instructions could not be activated.",
    });
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("resolveClosure (Server Action)", () => {
  it("throws on a malformed request, as before", async () => {
    await expect(
      resolveClosure(form({ closureId: "nope", outcome: "resolved" })),
    ).rejects.toThrow();
    await expect(
      resolveClosure(form({ closureId: UUID, outcome: "maybe" })),
    ).rejects.toThrow();
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("throws when the request is no longer pending", async () => {
    useDb(recordingDb().db);
    await expect(
      resolveClosure(form({ closureId: UUID, outcome: "resolved" })),
    ).rejects.toThrow("Closure request is no longer pending");
    expect(audit).not.toHaveBeenCalled();
  });

  it("closes the account, records who decided and returns nothing", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && query.calls.some((item) => item.method === "single")
        ? { data: { user_id: "partner-9" } }
        : { data: null, error: null },
    );
    useDb(db);
    expect(
      await resolveClosure(
        form({
          closureId: UUID,
          outcome: "resolved",
          notes: "  Verified by phone ",
        }),
      ),
    ).toBeUndefined();
    expect(queries[1].calls[0].args[0]).toMatchObject({
      status: "resolved",
      resolved_by: "admin-1",
      resolution_notes: "Verified by phone",
    });
    expect(queries[2].table).toBe("profiles");
    expect(queries[2].calls).toStrictEqual([
      { method: "update", args: [{ access_status: "closed" }] },
      { method: "eq", args: ["id", "partner-9"] },
    ]);
    expect(audit).toHaveBeenCalledWith({
      actorId: "admin-1",
      action: "account.closure_resolved",
      entityType: "account_closure_request",
      entityId: UUID,
      requestId: "request-1",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin");
  });

  it("keeps the account active when the request is declined", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && query.calls.some((item) => item.method === "single")
        ? { data: { user_id: "partner-9" } }
        : { data: null, error: null },
    );
    useDb(db);
    await resolveClosure(form({ closureId: UUID, outcome: "declined" }));
    expect(queries[1].calls[0].args[0]).toMatchObject({
      status: "declined",
      resolution_notes: null,
    });
    expect(queries[2].calls[0].args[0]).toStrictEqual({
      access_status: "active",
    });
  });
});

describe("standing terms (Server Actions)", () => {
  it("asks for the terms before reading the request headers", async () => {
    expect(
      await acceptStandingTerms(initial, form({ agreementVersionId: "nope" })),
    ).toStrictEqual({
      ok: false,
      message: "Select the standing terms to accept.",
    });
    expect(headers).not.toHaveBeenCalled();
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("records the acceptance with the browser's evidence", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    useDb(db);
    expect(
      await acceptStandingTerms(initial, form({ agreementVersionId: UUID })),
    ).toStrictEqual({
      ok: true,
      message:
        "Standing reinvest terms accepted. Unanswered maturities covered by these exact terms may be reinvested automatically.",
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "accept_standing_reinvest_terms",
        args: {
          p_investor_id: "partner-1",
          p_agreement_version_id: UUID,
          p_user_agent: "Browser/1.0",
          p_ip_fingerprint: `\\x${Buffer.from("ip:203.0.113.7").toString("hex")}`,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/profile");
  });

  it("falls back to unknown evidence and shows only recognised database messages", async () => {
    vi.mocked(headers).mockResolvedValue(
      new Headers() as unknown as Awaited<ReturnType<typeof headers>>,
    );
    const { db, rpcs } = recordingDb(() => ({
      error: { message: "secret detail" },
    }));
    useDb(db);
    expect(
      await acceptStandingTerms(initial, form({ agreementVersionId: UUID })),
    ).toStrictEqual({
      ok: false,
      message: "The standing terms could not be accepted.",
    });
    expect(rpcs[0].args).toMatchObject({
      p_user_agent: "unknown",
      p_ip_fingerprint: `\\x${Buffer.from("ip:unknown").toString("hex")}`,
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("revokes, and throws when the database refuses", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    useDb(db);
    expect(await revokeStandingTerms()).toBeUndefined();
    expect(rpcs).toStrictEqual([
      {
        rpc: "revoke_standing_reinvest_authorization",
        args: { p_investor_id: "partner-1", p_request_id: "request-1" },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/profile");
    useDb(recordingDb(() => ({ error: { message: "boom" } })).db);
    await expect(revokeStandingTerms()).rejects.toThrow("Revocation failed.");
  });
});

// ---------------------------------------------------------------------------
// The same commands on the agent channel.
// ---------------------------------------------------------------------------

describe("commands called by an agent", () => {
  it("marks audit events with the channel and the client", async () => {
    const { db } = recordingDb((query) =>
      "table" in query && query.calls.some((item) => item.method === "insert")
        ? { data: { id: "bank-2" }, error: null }
        : { data: null, error: null },
    );
    const result = await saveBankInstructionsCommand(
      testContext("admin", { db, requestIds: ["call-request"] }),
      bankInstructionsInput.parse({
        bankName: "New Bank",
        accountName: "OURMU Ventures",
        accountNumber: "222",
        instructions: "Reference: your name.",
      }),
    );
    expect(result).toMatchObject({
      ok: true,
      data: { bankInstructionsId: "bank-2" },
    });
    expect(audit).toHaveBeenCalledWith({
      actorId: ADMIN_ID,
      action: "bank_instructions.activated",
      entityType: "bank_instructions",
      entityId: "bank-2",
      requestId: "call-request",
      metadata: { channel: "mcp", client_id: CLIENT_ID },
    });
    // The agent path never touches a cookie session or the web's id source.
    expect(createClient).not.toHaveBeenCalled();
    expect(requestId).not.toHaveBeenCalled();
  });

  it("records an agreement acceptance with the agent's evidence", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    const result = await acceptStandingTermsCommand(
      testContext("partner", { db, requestIds: ["call-request"] }),
      { agreementVersionId: UUID },
    );
    expect(result.ok).toBe(true);
    expect(rpcs[0].args).toStrictEqual({
      p_investor_id: PARTNER_ID,
      p_agreement_version_id: UUID,
      p_user_agent: "mcp/Test Agent test-client/1.0",
      p_ip_fingerprint: "\\xabcdef",
      p_request_id: "call-request",
    });
    expect(headers).not.toHaveBeenCalled();
  });

  it("checks ownership with an explicit owner filter when there is no session client", async () => {
    const { db, queries } = recordingDb(() => ({
      data: { id: UUID },
      error: null,
    }));
    const result = await renameInvestmentCommand(
      testContext("partner", { db }),
      renameInvestmentInput.parse({ investmentId: UUID, alias: " Boat " }),
    );
    expect(result).toMatchObject({ ok: true, data: { alias: "Boat" } });
    expect(queries).toHaveLength(2);
    for (const query of queries) {
      expect(filtersOf(query)).toStrictEqual([
        ["eq", "id", UUID],
        ["eq", "investor_id", PARTNER_ID],
      ]);
    }
    expect(createClient).not.toHaveBeenCalled();
  });

  it("does not rename an investment the caller does not own", async () => {
    const { db, queries } = recordingDb(() => ({ data: null, error: null }));
    const result = await renameInvestmentCommand(
      testContext("partner", { db }),
      {
        investmentId: UUID,
        alias: "Boat",
      },
    );
    expect(result).toMatchObject({ ok: false, code: "investment_unavailable" });
    expect(queries).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The tools built on them.
// ---------------------------------------------------------------------------

describe("exemplar tools", () => {
  it("use the command's own input schema", () => {
    expect(toolNamed("admin_bank_instructions_set")!.meta.inputSchema).toBe(
      bankInstructionsInput,
    );
    expect(toolNamed("admin_closure_resolve")!.meta.inputSchema).toBe(
      closureResolutionInput,
    );
    expect(toolNamed("partner_save_investment_account")!.meta.inputSchema).toBe(
      investmentAccountInput,
    );
    expect(toolNamed("partner_rename_investment")!.meta.inputSchema).toBe(
      renameInvestmentInput,
    );
    expect(toolNamed("partner_accept_standing_terms")!.meta.inputSchema).toBe(
      standingTermsInput,
    );
    // The deposit tool renames the typed phrase; every other field is the command's.
    const deposit = toolNamed("admin_allocate_bank_deposit")!.meta.inputSchema
      .shape;
    const { confirmation, ...rest } = depositAllocationInput.shape;
    expect(deposit.typedConfirmation).toBe(confirmation);
    for (const [name, field] of Object.entries(rest)) {
      expect(deposit[name], name).toBe(field);
    }
    expect(deposit).not.toHaveProperty("confirmation");
  });

  it("admin_settings_get returns what the settings page shows", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && query.table === "bank_instructions"
        ? { data: { bank_name: "Old Bank", account_number: "111" } }
        : {
            data: { contacts: ["ops@example.com"], enabled: true, revision: 3 },
          },
    );
    const result = await toolNamed("admin_settings_get")!.handler(
      testContext("admin", { db }),
      {},
      call,
    );
    expect(result).toMatchObject({
      ok: true,
      data: {
        bank_instructions: { bank_name: "Old Bank", account_number: "111" },
        maturity_email: { contacts: ["ops@example.com"], enabled: true },
      },
    });
    expect(queries.map((query) => query.table)).toStrictEqual([
      "bank_instructions",
      "maturity_email_settings",
    ]);
    // Explicit columns, never select("*").
    for (const query of queries) {
      expect(query.calls[0].method).toBe("select");
      expect(query.calls[0].args[0]).not.toContain("*");
    }
  });

  describe("admin_bank_instructions_set", () => {
    const tool = () => toolNamed("admin_bank_instructions_set")!;
    const input = bankInstructionsInput.parse({
      bankName: "New Bank",
      accountName: "OURMU Ventures",
      accountNumber: "222",
      instructions: "Reference: your name.",
    });
    const current = (accountNumber: string) =>
      recordingDb(() => ({
        data: {
          bank_name: "Old Bank",
          account_name: "OURMU Ventures",
          account_number: accountNumber,
          branch: null,
          swift_code: null,
          instructions: "Old instructions.",
        },
      })).db;

    it("is critical and its summary shows the current and the new details", async () => {
      expect(tool().meta).toMatchObject({
        critical: true,
        kind: "write",
        role: "admin",
      });
      const preview = await tool().preview!(
        testContext("admin", { db: current("111") }),
        input,
      );
      if (!preview.ok) throw new Error("preview failed");
      expect(preview.data.summary).toContain("Old Bank · OURMU Ventures · 111");
      expect(preview.data.summary).toContain("New Bank · OURMU Ventures · 222");
      expect(preview.data.revision).toMatch(/^[0-9a-f]{64}$/);
    });

    it("keeps the summary within the confirmation email when the current instructions are long", async () => {
      const long = recordingDb(() => ({
        data: {
          bank_name: "Old Bank",
          account_name: "OURMU Ventures",
          account_number: "111",
          branch: null,
          swift_code: null,
          instructions: "Old line. ".repeat(600),
        },
      })).db;
      const longInput = bankInstructionsInput.parse({
        bankName: "New Bank",
        accountName: "OURMU Ventures",
        accountNumber: "222",
        instructions: "New line. ".repeat(250),
      });
      const preview = await tool().preview!(
        testContext("admin", { db: long }),
        longInput,
      );
      if (!preview.ok) throw new Error("preview failed");
      const { summary } = preview.data;
      expect(summary.length).toBeLessThanOrEqual(
        MCP_CONFIRMATION_SUMMARY_MAX_CHARS,
      );
      // The current details are cut and say so; the new ones are whole.
      expect(summary).toContain("Old Bank · OURMU Ventures · 111");
      expect(summary).toContain(
        "(shortened; the portal shows the full current details)",
      );
      expect(summary).toContain(`Instructions: ${longInput.instructions}`);
      // The revision still covers the whole current row.
      const short = await tool().preview!(
        testContext("admin", { db: current("111") }),
        longInput,
      );
      if (!short.ok) throw new Error("preview failed");
      expect(preview.data.revision).not.toBe(short.data.revision);
    });

    it("changes revision when the current instructions change, so an old code is refused", async () => {
      const revisionFor = async (db: unknown) => {
        const preview = await tool().preview!(
          testContext("admin", { db }),
          input,
        );
        if (!preview.ok) throw new Error("preview failed");
        return preview.data.revision;
      };
      const first = await revisionFor(current("111"));
      expect(await revisionFor(current("111"))).toBe(first);
      expect(await revisionFor(current("999"))).not.toBe(first);
      expect(await revisionFor(recordingDb().db)).not.toBe(first);
    });
  });

  describe("partner_accept_standing_terms", () => {
    const tool = () => toolNamed("partner_accept_standing_terms")!;

    it("is critical and names the exact terms in its summary", async () => {
      expect(tool().meta).toMatchObject({ critical: true, role: "partner" });
      const { db, queries } = recordingDb(() => ({
        data: {
          id: UUID,
          version: "2026.2",
          title: "Participation Agreement",
          content_hash: "abc123",
        },
      }));
      const preview = await tool().preview!(testContext("partner", { db }), {
        agreementVersionId: UUID,
      });
      if (!preview.ok) throw new Error("preview failed");
      expect(preview.data.summary).toContain("Test Partner");
      expect(preview.data.summary).toContain("Participation Agreement");
      expect(preview.data.summary).toContain("2026.2");
      expect(preview.data.revision).toBe(`${UUID}:abc123`);
      expect(filtersOf(queries[0])).toContainEqual([
        "eq",
        "is_legally_approved",
        true,
      ]);
    });

    it("refuses terms that are not published, before any code is sent", async () => {
      const preview = await tool().preview!(
        testContext("partner", { db: recordingDb().db }),
        { agreementVersionId: UUID },
      );
      expect(preview).toMatchObject({
        ok: false,
        code: "standing_terms_unavailable",
      });
    });
  });

  it.each([false, true])(
    "admin_allocate_bank_deposit passes the typed phrase and the grant's two-factor state (replayed: %s)",
    async (replayed) => {
      const { db, rpcs } = recordingDb(() => ({
        data: { deposit_id: "deposit-1", replayed },
        error: null,
      }));
      const tool = toolNamed("admin_allocate_bank_deposit")!;
      const input = tool.meta.inputSchema.parse({
        requestId: UUID,
        investorId: UUID,
        cycleId: UUID,
        agreementHash: "ab".repeat(32),
        bankReference: "DEP-1",
        receivedAmountUgx: "3,000,000",
        receivedDate: "2026-11-20",
        receivedTime: "",
        authorizedOn: "2026-11-20",
        authorizationMethod: "email",
        evidenceReference: "Mailbox: split instruction email",
        verificationNotes: "Matched statement line and instruction email.",
        identityVerified: "yes",
        splitVerified: "yes",
        agreementAccepted: "yes",
        typedConfirmation: "ALLOCATE",
        allocations: [
          {
            kind: "offline_placement",
            account_id: UUID,
            amount_ugx: "3000000",
          },
        ],
      });
      const result = await tool.handler(
        testContext("admin", { db, mfa: true }),
        input,
        call,
      );
      expect(result).toMatchObject({
        ok: true,
        data: { depositId: "deposit-1" },
      });
      // The database function audits under the input's request id, so the
      // tool records that id against the agent's call (the audit page's
      // "Agent" marker is found through it).
      if (replayed) {
        expect(linkRequestId).not.toHaveBeenCalled();
      } else {
        expect(linkRequestId).toHaveBeenCalledExactlyOnceWith(UUID);
      }
      expect(rpcs[0].args).toMatchObject({
        p_admin_id: ADMIN_ID,
        p_admin_aal2: true,
        p_request_id: UUID,
        p_received_amount_ugx: 3000000,
        p_confirmation: "ALLOCATE",
        p_agreement_accepted_offline: true,
        p_allocations: [
          {
            kind: "offline_placement",
            account_id: UUID,
            amount_ugx: "3000000",
          },
        ],
      });
    },
  );

  it("admin_allocate_bank_deposit refuses placements without the offline agreement, like the form", async () => {
    const { db, rpcs } = recordingDb();
    const tool = toolNamed("admin_allocate_bank_deposit")!;
    const input = tool.meta.inputSchema.parse({
      requestId: UUID,
      investorId: UUID,
      cycleId: UUID,
      agreementHash: "ab".repeat(32),
      bankReference: "DEP-1",
      receivedAmountUgx: "3000000",
      receivedDate: "2026-11-20",
      receivedTime: "",
      authorizedOn: "2026-11-20",
      authorizationMethod: "email",
      evidenceReference: "Mailbox: split instruction email",
      verificationNotes: "Matched statement line and instruction email.",
      identityVerified: "yes",
      splitVerified: "yes",
      typedConfirmation: "ALLOCATE",
      allocations: [
        { kind: "offline_placement", account_id: UUID, amount_ugx: "3000000" },
      ],
    });
    const result = await tool.handler(
      testContext("admin", { db }),
      input,
      call,
    );
    expect(result).toMatchObject({ ok: false, code: "invalid_input" });
    expect(rpcs).toHaveLength(0);
    expect(linkRequestId).not.toHaveBeenCalled();
  });

  it("admin_allocate_bank_deposit claims no audit rows when the allocation failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { db } = recordingDb(() => ({
      data: null,
      error: { code: "P0001", message: "deposit already allocated" },
    }));
    const tool = toolNamed("admin_allocate_bank_deposit")!;
    const input = tool.meta.inputSchema.parse({
      requestId: UUID,
      investorId: UUID,
      cycleId: UUID,
      agreementHash: "ab".repeat(32),
      bankReference: "DEP-1",
      receivedAmountUgx: "3000000",
      receivedDate: "2026-11-20",
      receivedTime: "",
      authorizedOn: "2026-11-20",
      authorizationMethod: "email",
      evidenceReference: "Mailbox: split instruction email",
      verificationNotes: "Matched statement line and instruction email.",
      identityVerified: "yes",
      splitVerified: "yes",
      agreementAccepted: "yes",
      typedConfirmation: "ALLOCATE",
      allocations: [
        { kind: "offline_placement", account_id: UUID, amount_ugx: "3000000" },
      ],
    });
    const result = await tool.handler(
      testContext("admin", { db, mfa: true }),
      input,
      call,
    );
    expect(result).toMatchObject({ ok: false, code: "deposit_not_allocated" });
    expect(linkRequestId).not.toHaveBeenCalled();
  });

  it("partner_revoke_agent_grant only ever revokes the caller's own grant", async () => {
    const { revokeGrants } = await import("@/lib/mcp/store");
    const spy = vi.mocked(revokeGrants);
    spy.mockResolvedValue(1);
    const tool = toolNamed("partner_agent_grant_revoke")!;
    const result = await tool.handler(
      testContext("partner", { requestIds: ["call-request"] }),
      { clientId: CLIENT_ID },
      call,
    );
    expect(spy.mock.calls[0][0]).toMatchObject({
      actorId: PARTNER_ID,
      userId: PARTNER_ID,
      clientId: CLIENT_ID,
      adminAal2: false,
      requestId: "call-request",
    });
    expect(result).toMatchObject({ ok: true, data: { current: true } });
    spy.mockResolvedValue(0);
    expect(
      await tool.handler(testContext("partner"), { clientId: UUID }, call),
    ).toMatchObject({ ok: false, code: "agent_not_connected" });
  });
});
