import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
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
    error?.message?.includes("begin processing") ? error.message : fallback,
}));
vi.mock("@/lib/env", () => ({
  getServerEnv: () => ({
    IDENTITY_MASTER_KEY_BASE64: Buffer.alloc(32, 7).toString("base64"),
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));

import {
  beginMaturityProcessing,
  confirmMaturityAmounts,
  reopenMaturityInstruction,
} from "@/actions/maturity";
import { requireAdmin, requireInvestor } from "@/lib/auth";
import { saveAdminPayoutDestination as saveAdminPayoutDestinationCommand } from "@/lib/commands/admin-payout";
import {
  beginMaturityProcessing as beginMaturityProcessingCommand,
  confirmMaturityAmounts as confirmMaturityAmountsCommand,
  fulfillMaturityInstruction as fulfillMaturityInstructionCommand,
  maturityChoiceInput,
  reopenMaturityInstruction as reopenMaturityInstructionCommand,
  submitMaturityInstruction as submitMaturityInstructionCommand,
} from "@/lib/commands/maturity";
import { requestId } from "@/lib/db";
import { decryptPayoutReference } from "@/lib/security/crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { headers } from "next/headers";
import { revalidatePath } from "next/cache";

import {
  ADMIN_ID,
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

const blank = { ok: false, message: "" };

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function sessionWithAal(level: "aal1" | "aal2") {
  vi.mocked(createClient).mockResolvedValue({
    auth: {
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: { currentLevel: level },
        }),
      },
    },
  } as never);
}

function serviceClient(answer: Parameters<typeof recordingDb>[0]) {
  const recorded = recordingDb(answer);
  vi.mocked(createAdminClient).mockReturnValue(recorded.db as never);
  return recorded;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireAdmin).mockResolvedValue({ id: ADMIN_ID } as never);
  vi.mocked(requireInvestor).mockResolvedValue({ id: PARTNER_ID } as never);
  vi.mocked(requestId).mockReturnValue("web-request" as never);
});

// The three actions of src/actions/maturity.ts that had no test of their own:
// what the forms rely on, pinned before and after the extraction.
describe("maturity Server Actions keep their contract", () => {
  it("beginMaturityProcessing locks with the session's two-factor state and returns nothing", async () => {
    sessionWithAal("aal2");
    const { rpcs } = serviceClient(() => ({ error: null }));
    await expect(
      beginMaturityProcessing(form({ instructionId: INSTRUCTION })),
    ).resolves.toBeUndefined();
    expect(rpcs).toStrictEqual([
      {
        rpc: "begin_maturity_instruction_processing",
        args: {
          p_admin_id: ADMIN_ID,
          p_instruction_id: INSTRUCTION,
          p_admin_aal2: true,
          p_request_id: "web-request",
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/maturities");
  });

  it("beginMaturityProcessing passes an unchecked id on and throws what the database said", async () => {
    sessionWithAal("aal1");
    const { rpcs } = serviceClient(() => ({
      error: { message: "private detail" },
    }));
    await expect(beginMaturityProcessing(form({}))).rejects.toThrow(
      "Processing could not begin.",
    );
    expect(rpcs[0].args).toMatchObject({
      p_instruction_id: "",
      p_admin_aal2: false,
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("confirmMaturityAmounts refuses a malformed id before the database", async () => {
    const { rpcs } = serviceClient(() => ({ error: null }));
    expect(
      await confirmMaturityAmounts(blank, form({ instructionId: "nope" })),
    ).toStrictEqual({
      ok: false,
      message: "The confirmation could not be recorded.",
    });
    expect(rpcs).toHaveLength(0);
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("confirmMaturityAmounts confirms as the signed-in partner", async () => {
    const { rpcs } = serviceClient(() => ({ error: null }));
    expect(
      await confirmMaturityAmounts(blank, form({ instructionId: INSTRUCTION })),
    ).toStrictEqual({
      ok: true,
      message:
        "Amounts confirmed. An admin will now complete the payout and reinvestment.",
    });
    expect(rpcs[0]).toStrictEqual({
      rpc: "confirm_maturity_amounts",
      args: {
        p_investor_id: PARTNER_ID,
        p_instruction_id: INSTRUCTION,
        p_request_id: "web-request",
      },
    });
    expect(vi.mocked(revalidatePath).mock.calls.map(([path]) => path)).toEqual([
      "/investments",
      "/dashboard",
      "/admin/maturities",
    ]);
    // A partner action never reads the two-factor state.
    expect(createClient).not.toHaveBeenCalled();
  });

  it("confirmMaturityAmounts shows only the safe message when the database refuses", async () => {
    serviceClient(() => ({ error: { message: "private detail" } }));
    expect(
      await confirmMaturityAmounts(blank, form({ instructionId: INSTRUCTION })),
    ).toStrictEqual({
      ok: false,
      message: "The confirmation could not be recorded.",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("reopenMaturityInstruction asks for notes before anything else", async () => {
    const { rpcs } = serviceClient(() => ({ error: null }));
    expect(
      await reopenMaturityInstruction(
        blank,
        form({ instructionId: INSTRUCTION, notes: "too short" }),
      ),
    ).toStrictEqual({
      ok: false,
      message: "Explain the resolution so the partner can revise.",
    });
    expect(rpcs).toHaveLength(0);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("reopenMaturityInstruction reopens with the notes and the session's two-factor state", async () => {
    sessionWithAal("aal2");
    const { rpcs } = serviceClient(() => ({ error: null }));
    expect(
      await reopenMaturityInstruction(
        blank,
        form({
          instructionId: INSTRUCTION,
          notes: "  Choose the cycle that is open now.  ",
        }),
      ),
    ).toStrictEqual({
      ok: true,
      message:
        "Instruction reopened. The partner can now revise and re-confirm.",
    });
    expect(rpcs[0]).toStrictEqual({
      rpc: "reopen_maturity_instruction",
      args: {
        p_admin_id: ADMIN_ID,
        p_instruction_id: INSTRUCTION,
        p_notes: "Choose the cycle that is open now.",
        p_admin_aal2: true,
        p_request_id: "web-request",
      },
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/maturities");
  });
});

const maturedInvestment = {
  status: "matured",
  record_origin: "portal",
  payout_basis: "projected",
  offline_settlement_id: null,
  principal_ugx: 1_000_000,
  projected_return_ugx: 300_000,
  investment_cycles: { actual_return_bps: 3000 },
  maturity_instructions: null,
};

function choice(overrides: Record<string, unknown> = {}) {
  return maturityChoiceInput.parse({
    investmentId: INVESTMENT,
    choice: "reinvest_all",
    targetCycleId: CYCLE,
    expectedAgreementVersionId: AGREEMENT,
    agreementAccepted: "yes",
    expectedReturnBasis: "actual",
    expectedActualReturnBps: 3000,
    ...overrides,
  });
}

function isSingleRead(query: RecordedQuery) {
  return query.calls.some((call) => call.method === "maybeSingle");
}

describe("maturity commands called by an agent", () => {
  const expectedState = { id: null, revision_count: null, updated_at: null };
  it("records a reinvesting choice as the caller, with the agent's evidence", async () => {
    const { db, queries, rpcs } = recordingDb((query) =>
      "rpc" in query
        ? { data: INSTRUCTION, error: null }
        : { data: maturedInvestment, error: null },
    );
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db, requestIds: ["call-request"] }),
      choice(),
      expectedState,
    );
    expect(result).toStrictEqual({
      ok: true,
      message:
        "Your instructions have been recorded. No further action is needed now. You can revise your choice until our team begins processing.",
      data: { instructionId: INSTRUCTION },
    });
    // Service-role read: the owner filter is the only line.
    expect(queries[0].table).toBe("investments");
    expect(filtersOf(queries[0])).toStrictEqual([
      ["eq", "id", INVESTMENT],
      ["eq", "investor_id", PARTNER_ID],
    ]);
    expect(rpcs[0]).toStrictEqual({
      rpc: "submit_confirmed_maturity_instruction",
      args: {
        p_investor_id: PARTNER_ID,
        p_investment_id: INVESTMENT,
        p_choice: "reinvest_all",
        p_custom_split: false,
        p_requested_withdrawal_ugx: null,
        p_target_cycle_id: CYCLE,
        p_payout_destination_id: null,
        p_agreement_accepted: true,
        p_destination_confirmed: false,
        p_request_id: "call-request",
        p_user_agent: "mcp/Test Agent test-client/1.0",
        p_ip_fingerprint: "\\xabcdef",
        p_expected_agreement_version_id: AGREEMENT,
        p_expected_amount_basis: "actual",
        p_expected_actual_return_bps: 3000,
        p_expected_instruction: expectedState,
      },
    });
    // Nothing of the browser was touched.
    expect(headers).not.toHaveBeenCalled();
    expect(requestId).not.toHaveBeenCalled();
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "fulfilled", needs_resolution: false }, /^Your reinvestment is active\./],
    [{ status: "requested", needs_resolution: true }, /not active yet\. Our team needs to review it/],
  ])("reports whether a Dobolo activated: %o", async (outcome, message) => {
    const { db, queries } = recordingDb((query) => {
      if ("rpc" in query) return { data: INSTRUCTION, error: null };
      return {
        data: query.table === "investments" ? maturedInvestment : outcome,
        error: null,
      };
    });
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice(),
      expectedState,
    );
    expect(result).toMatchObject({
      ok: true,
      message: expect.stringMatching(message),
      data: { instructionId: INSTRUCTION },
    });
    expect(filtersOf(queries[1])).toStrictEqual([
      ["eq", "id", INSTRUCTION],
      ["eq", "investor_id", PARTNER_ID],
    ]);
  });

  it("blocks a projected reinvestment before any write", async () => {
    const { db, rpcs } = recordingDb(() => ({
      data: { ...maturedInvestment, investment_cycles: { actual_return_bps: null } },
      error: null,
    }));
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice({ expectedReturnBasis: "projected", expectedActualReturnBps: undefined }),
      expectedState,
    );
    expect(result).toMatchObject({ ok: false, code: "actual_return_pending" });
    expect(rpcs).toHaveLength(0);
  });

  it("sends the displayed actual rate with an actual basis", async () => {
    const { db, rpcs } = recordingDb((query) =>
      "rpc" in query
        ? { data: INSTRUCTION, error: null }
        : {
            data: {
              ...maturedInvestment,
              investment_cycles: { actual_return_bps: 2735 },
            },
            error: null,
          },
    );
    await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice({ expectedReturnBasis: "actual", expectedActualReturnBps: 2735 }),
      expectedState,
    );
    expect(rpcs[0].args).toMatchObject({
      p_expected_amount_basis: "actual",
      p_expected_actual_return_bps: 2735,
    });
  });

  it("refuses an investment that is not the caller's, without writing", async () => {
    const { db, rpcs } = recordingDb(() => ({ data: null, error: null }));
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice(),
      expectedState,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "investment_not_matured",
      message:
        "This investment is not available for withdrawal or reinvestment.",
    });
    expect(rpcs).toHaveLength(0);
  });

  it("looks a saved payout destination up among the caller's own and refuses another's", async () => {
    const { db, queries, rpcs } = recordingDb((query) =>
      "table" in query && query.table === "investments"
        ? { data: maturedInvestment, error: null }
        : { data: null, error: null },
    );
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice({
        choice: "withdraw_all",
        targetCycleId: "",
        expectedAgreementVersionId: "",
        agreementAccepted: "",
        payoutDestinationId: DESTINATION,
        destinationConfirmed: "yes",
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      code: "destination_unavailable",
      message: "The selected payout destination is not available.",
    });
    expect(queries[1].table).toBe("payout_destinations");
    expect(filtersOf(queries[1])).toStrictEqual([
      ["eq", "id", DESTINATION],
      ["eq", "investor_id", PARTNER_ID],
      ["eq", "is_active", true],
    ]);
    expect(rpcs).toHaveLength(0);
  });

  it("encrypts a new payout destination and saves it under the caller", async () => {
    const { db, queries, rpcs } = recordingDb((query) => {
      if ("rpc" in query) return { data: INSTRUCTION, error: null };
      if (query.table === "investments")
        return { data: maturedInvestment, error: null };
      return query.calls.some((call) => call.method === "insert")
        ? { data: { id: DESTINATION }, error: null }
        : { data: null, error: null };
    });
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice({
        choice: "withdraw_all",
        targetCycleId: "",
        expectedAgreementVersionId: "",
        agreementAccepted: "",
        channel: "bank",
        providerLabel: "Example Bank",
        accountName: "Test Partner",
        accountReference: "0123456789",
        destinationConfirmed: "yes",
      }),
    );
    expect(result.ok).toBe(true);
    const insert = queries[2].calls.find((call) => call.method === "insert")!
      .args[0] as Record<string, unknown>;
    expect(insert).toMatchObject({
      investor_id: PARTNER_ID,
      channel: "bank",
      provider_label: "Example Bank",
      account_name: "Test Partner",
      account_last_four: "6789",
      is_active: true,
    });
    expect(JSON.stringify(insert)).not.toContain("0123456789");
    expect(JSON.stringify(rpcs)).not.toContain("0123456789");
    expect(rpcs[0].args).toMatchObject({
      p_payout_destination_id: DESTINATION,
      p_destination_confirmed: true,
      p_target_cycle_id: null,
      p_expected_agreement_version_id: null,
    });
  });

  it("includes a new encrypted destination in the guarded transaction", async () => {
    const { db, queries, rpcs } = recordingDb((query) => {
      if ("rpc" in query) return { data: null, error: { code: "40001" } };
      return {
        data: query.table === "investments" ? maturedInvestment : null,
        error: null,
      };
    });
    const result = await submitMaturityInstructionCommand(
      testContext("partner", { db }),
      choice({
        choice: "withdraw_roi_reinvest_principal",
        requestedWithdrawalUgx: "300000",
        channel: "bank",
        providerLabel: "Example Bank",
        accountName: "Test Partner",
        accountReference: "0123456789",
        destinationConfirmed: "yes",
      }),
      expectedState,
    );
    expect(result).toMatchObject({
      ok: false,
      code: "maturity_choice_changed",
    });
    expect(
      queries
        .flatMap((query) => query.calls)
        .some((item) => item.method === "insert"),
    ).toBe(false);
    expect(rpcs[0]).toMatchObject({
      rpc: "submit_confirmed_maturity_instruction",
      args: {
        p_expected_instruction: expectedState,
        p_new_destination: {
          account_last_four: "6789",
          account_ref_ciphertext: expect.any(String),
        },
      },
    });
    expect(JSON.stringify(rpcs)).not.toContain("0123456789");
  });

  it("confirms revised amounts only as the caller", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    const result = await confirmMaturityAmountsCommand(
      testContext("partner", { db, requestIds: ["call-request"] }),
      { instructionId: INSTRUCTION },
    );
    expect(result).toMatchObject({
      ok: true,
      data: { instructionId: INSTRUCTION },
    });
    expect(rpcs[0].args).toStrictEqual({
      p_investor_id: PARTNER_ID,
      p_instruction_id: INSTRUCTION,
      p_request_id: "call-request",
    });
  });

  it("passes the grant's two-factor state to the administrator functions", async () => {
    for (const mfa of [true, false]) {
      const { db, rpcs } = recordingDb(() => ({ data: null, error: null }));
      const ctx = () => testContext("admin", { db, mfa });
      await beginMaturityProcessingCommand(ctx(), {
        instructionId: INSTRUCTION,
      });
      await reopenMaturityInstructionCommand(ctx(), {
        instructionId: INSTRUCTION,
        notes: "Choose the open cycle.",
      });
      await fulfillMaturityInstructionCommand(ctx(), {
        instructionId: INSTRUCTION,
        confirmation: "yes",
        intent: "complete",
      });
      expect(rpcs.map((call) => call.rpc)).toStrictEqual([
        "begin_maturity_instruction_processing",
        "reopen_maturity_instruction",
        "fulfill_maturity_instruction",
      ]);
      for (const call of rpcs) {
        expect(call.args).toMatchObject({
          p_admin_id: ADMIN_ID,
          p_admin_aal2: mfa,
        });
      }
    }
    expect(createClient).not.toHaveBeenCalled();
  });

  it("returns a failure with a code where the action threw", async () => {
    const { db } = recordingDb(() => ({
      error: { message: "begin processing before fulfillment" },
    }));
    expect(
      await beginMaturityProcessingCommand(testContext("admin", { db }), {
        instructionId: INSTRUCTION,
      }),
    ).toStrictEqual({
      ok: false,
      code: "processing_not_begun",
      message: "begin processing before fulfillment",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("returns what the database did when fulfilling, with the form's message", async () => {
    const outcomes = [
      [
        { fulfilled: true, actual_payout_ugx: 300000, reinvestment_id: "new" },
        "Maturity instruction fulfilled atomically.",
      ],
      [
        { held: true, reason: "destination cycle is not open" },
        "Held for resolution: destination cycle is not open. Reopen it with notes so the partner can revise and re-confirm. No placement was created.",
      ],
      [
        { pending_partner_confirmation: true, proposed_payout_ugx: 250000 },
        "The actual return differs from the projection, so the new amounts are pending partner confirmation. Nothing was paid or reinvested yet.",
      ],
      [
        { already_accepted: true },
        "These amounts are already accepted. Review completion to finish the instruction. Nothing was paid or reinvested.",
      ],
    ] as const;
    for (const [outcome, message] of outcomes) {
      const { db, rpcs } = recordingDb(() => ({ data: outcome, error: null }));
      const result = await fulfillMaturityInstructionCommand(
        testContext("admin", { db, requestIds: ["call-request"] }),
        {
          instructionId: INSTRUCTION,
          actualRoiUgx: "300000",
          payoutReference: " TRANSFER-1 ",
          destinationVerified: "yes",
          confirmation: "yes",
          intent: "complete",
        },
      );
      expect(result).toStrictEqual({ ok: true, message, data: { outcome } });
      expect(rpcs[0].args).toStrictEqual({
        p_admin_id: ADMIN_ID,
        p_instruction_id: INSTRUCTION,
        p_actual_roi_ugx: 300000,
        p_payout_reference: "TRANSFER-1",
        p_confirmation: "FULFILL",
        p_admin_aal2: true,
        p_request_id: "call-request",
        p_destination_verified: true,
      });
    }
  });

  it("saves an administrator-verified destination encrypted, never in plain text", async () => {
    const { db, queries, rpcs } = recordingDb((query) => {
      if ("rpc" in query)
        return { data: { needs_resolution: false }, error: null };
      return isSingleRead(query) && query.table === "profiles"
        ? {
            data: {
              phone: "+256700001234",
              updated_at: "2026-10-05T00:00:00Z",
            },
            error: null,
          }
        : {
            data: { investor_id: PARTNER_ID, status: "requested" },
            error: null,
          };
    });
    const result = await saveAdminPayoutDestinationCommand(
      testContext("admin", { db, requestIds: ["call-request"] }),
      {
        instructionId: INSTRUCTION,
        channel: "mobile_money",
        providerLabel: "MTN",
        accountName: "Test Partner",
        referenceSource: "profile_phone",
        accountReference: "",
        verificationMethod: "phone",
        offlineVerified: "yes",
      },
    );
    expect(result).toMatchObject({
      ok: true,
      data: { instructionId: INSTRUCTION, needsResolution: false },
    });
    expect(queries.map((query) => query.table)).toStrictEqual([
      "maturity_instructions",
      "profiles",
    ]);
    expect(filtersOf(queries[1])).toStrictEqual([["eq", "id", PARTNER_ID]]);
    const args = rpcs[0].args as {
      p_destination: Record<string, string> & { key_version: number };
    } & Record<string, unknown>;
    expect(args).toMatchObject({
      p_admin_id: ADMIN_ID,
      p_admin_aal2: true,
      p_instruction_id: INSTRUCTION,
      p_request_id: "call-request",
      p_expected_profile_updated_at: "2026-10-05T00:00:00Z",
    });
    expect(JSON.stringify(args)).not.toContain("+256700001234");
    const destination = args.p_destination;
    expect(
      decryptPayoutReference({
        ciphertext: Buffer.from(
          destination.account_ref_ciphertext.slice(2),
          "hex",
        ),
        iv: Buffer.from(destination.account_ref_iv.slice(2), "hex"),
        authTag: Buffer.from(destination.account_ref_auth_tag.slice(2), "hex"),
        keyVersion: destination.key_version,
      }),
    ).toBe("+256700001234");
    expect(requestId).not.toHaveBeenCalled();
  });

  it("refuses a destination for an instruction that is already locked", async () => {
    const { db, rpcs } = recordingDb(() => ({
      data: { investor_id: PARTNER_ID, status: "processing" },
      error: null,
    }));
    const result = await saveAdminPayoutDestinationCommand(
      testContext("admin", { db }),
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
    expect(result).toMatchObject({
      ok: false,
      code: "instruction_not_pending",
    });
    expect(rpcs).toHaveLength(0);
  });
});
