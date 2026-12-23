import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: "https://partners.example.org" }),
  getServerEnv: () => ({
    IDENTITY_MASTER_KEY_BASE64: Buffer.alloc(32, 7).toString("base64"),
  }),
}));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/mcp/store", () => ({
  createConfirmation: vi.fn(),
  discardConfirmation: vi.fn(),
  consumeConfirmation: vi.fn(),
  releaseConfirmation: vi.fn(),
}));

import { EmailQuotaError } from "@/lib/email/quota";
import { sendTransactionalEmail } from "@/lib/email/send";
import {
  canonicalJson,
  claimConfirmation,
  releaseClaim,
  requestConfirmation,
  toolInputHash,
} from "@/lib/mcp/step-up";
import {
  consumeConfirmation,
  createConfirmation,
  discardConfirmation,
  releaseConfirmation,
} from "@/lib/mcp/store";

import { testSession } from "./helpers/mcp-session";

const { actor } = testSession({ role: "admin" });
const call = {
  actor,
  tool: "admin_bank_instructions_set",
  args: { bankName: "New Bank", accountNumber: "222" },
  preview: { summary: "Replace the bank instructions.", revision: "rev-1" },
  requestId: "f0000000-0000-4000-8000-000000000001",
};
const expiresAt = "2026-12-23T12:10:00.000Z";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createConfirmation).mockImplementation(async (input) => ({
    status: "created",
    confirmationId: input.confirmationId,
    expiresAt,
    method: "email_code",
  }));
  vi.mocked(discardConfirmation).mockResolvedValue(true);
  vi.mocked(releaseConfirmation).mockResolvedValue(true);
  vi.mocked(sendTransactionalEmail).mockResolvedValue("email-1");
});

describe("canonicalJson()", () => {
  it("does not depend on key order and drops undefined members", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[2,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalJson({ a: 1, b: 2 })).toBe(canonicalJson({ b: 2, a: 1 }));
    expect(canonicalJson(undefined)).toBe("null");
  });
});

describe("toolInputHash()", () => {
  const base = { tool: "partner_x", userId: "user-1", args: { a: 1 } };
  it("is 64 hex characters, bound to tool, user, arguments and revision", () => {
    const hash = toolInputHash(base);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(toolInputHash({ ...base, args: { a: 1 } })).toBe(hash);
    expect(toolInputHash({ ...base, tool: "partner_y" })).not.toBe(hash);
    expect(toolInputHash({ ...base, userId: "user-2" })).not.toBe(hash);
    expect(toolInputHash({ ...base, args: { a: 2 } })).not.toBe(hash);
    expect(toolInputHash({ ...base, revision: "r1" })).not.toBe(hash);
    expect(toolInputHash({ ...base, revision: "r1" })).not.toBe(
      toolInputHash({ ...base, revision: "r2" }),
    );
  });
});

describe("requestConfirmation()", () => {
  it("stores only fingerprints and emails the code with the summary", async () => {
    const result = await requestConfirmation(call);
    const stored = vi.mocked(createConfirmation).mock.calls[0][0];
    const sent = vi.mocked(sendTransactionalEmail).mock.calls[0][0];
    const code = sent.agentConfirmation!.code;

    expect(code).toMatch(/^[0-9]{8}$/);
    expect(stored.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(stored).toMatchObject({
      userId: actor.userId,
      clientId: actor.clientId,
      tool: call.tool,
      summary: call.preview.summary,
      requestId: call.requestId,
      inputHash: toolInputHash({
        tool: call.tool,
        userId: actor.userId,
        args: call.args,
        revision: "rev-1",
      }),
    });
    expect(sent).toMatchObject({
      to: "admin@example.com",
      template: "agent_confirmation_code",
      agentConfirmation: {
        summary: call.preview.summary,
        clientName: "Test Agent",
        expiresInMinutes: 10,
        manageUrl: "https://partners.example.org/admin/settings",
      },
    });
    expect(result).toMatchObject({
      status: "confirmation_required",
      confirmation_id: stored.confirmationId,
      method: "email_code",
      summary: call.preview.summary,
      expires_at: expiresAt,
    });
    expect(JSON.stringify(result)).not.toContain(code);
  });

  it("sends partners to their profile to remove the agent", async () => {
    await requestConfirmation({ ...call, actor: testSession().actor });
    expect(
      vi.mocked(sendTransactionalEmail).mock.calls[0][0].agentConfirmation!.manageUrl,
    ).toBe("https://partners.example.org/profile");
  });

  it("reuses a pending confirmation without another email", async () => {
    vi.mocked(createConfirmation).mockResolvedValue({
      status: "reused",
      confirmationId: "earlier-id",
      expiresAt,
      method: "email_code",
    });
    const result = await requestConfirmation(call);
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: "confirmation_required",
      confirmation_id: "earlier-id",
    });
    expect(result.message).toContain("no new email was sent");
  });

  it.each([
    ["confirmation_locked", "confirmation_locked"],
    ["code_budget_user_day", "confirmation_unavailable"],
    ["code_budget_day", "confirmation_unavailable"],
    ["code_budget_month", "confirmation_unavailable"],
    ["agent_access_off", "agent_access_off"],
    ["grant_missing", "grant_missing"],
  ] as const)("maps the refusal %s to %s", async (code, expected) => {
    vi.mocked(createConfirmation).mockResolvedValue({
      status: "refused",
      code,
      retryAfterSeconds: 1800,
    });
    const result = await requestConfirmation(call);
    expect(result).toMatchObject({ status: "error", code: expected });
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
    if (expected.startsWith("confirmation")) {
      expect(result).toMatchObject({ retry_after_seconds: 1800 });
    }
  });

  it("discards the confirmation and refunds the email when the provider refused it", async () => {
    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new EmailQuotaError("EMAIL_DAILY_QUOTA_EXCEEDED"),
    );
    const result = await requestConfirmation(call);
    expect(result).toMatchObject({ status: "error", code: "confirmation_unavailable" });
    expect(discardConfirmation).toHaveBeenCalledWith({
      confirmationId: vi.mocked(createConfirmation).mock.calls[0][0].confirmationId,
      userId: actor.userId,
      refundEmail: true,
    });
  });

  it("does not refund the email when the provider may have sent it", async () => {
    vi.mocked(sendTransactionalEmail).mockRejectedValue(
      new Error("EMAIL_PROVIDER_TIMEOUT"),
    );
    await requestConfirmation(call);
    expect(discardConfirmation).toHaveBeenCalledWith(
      expect.objectContaining({ refundEmail: false }),
    );
  });
});

describe("claimConfirmation()", () => {
  const confirmation = {
    id: "f0000000-0000-4000-8000-0000000000aa",
    code: "12345678",
  };

  it("lets the command run only when the database consumed it", async () => {
    vi.mocked(consumeConfirmation).mockResolvedValue({
      status: "consumed",
      attemptsLeft: 4,
      retryAfterSeconds: null,
    });
    expect(await claimConfirmation({ ...call, confirmation })).toStrictEqual({
      ok: true,
      confirmationId: confirmation.id,
    });
    const claimed = vi.mocked(consumeConfirmation).mock.calls[0][0];
    expect(claimed.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(claimed)).not.toContain(confirmation.code);
    expect(claimed.inputHash).toBe(
      toolInputHash({
        tool: call.tool,
        userId: actor.userId,
        args: call.args,
        revision: "rev-1",
      }),
    );
  });

  it("binds the code fingerprint to the confirmation id", async () => {
    vi.mocked(consumeConfirmation).mockResolvedValue({
      status: "consumed",
      attemptsLeft: 4,
      retryAfterSeconds: null,
    });
    await claimConfirmation({ ...call, confirmation });
    await claimConfirmation({
      ...call,
      confirmation: { ...confirmation, id: "f0000000-0000-4000-8000-0000000000bb" },
    });
    const [first, second] = vi.mocked(consumeConfirmation).mock.calls;
    expect(first[0].codeHash).not.toBe(second[0].codeHash);
  });

  it.each([
    ["wrong_code", "confirmation_invalid", 3],
    ["exhausted", "confirmation_invalid", 0],
    ["used", "confirmation_invalid", null],
    ["superseded", "confirmation_invalid", null],
    ["not_found", "confirmation_invalid", null],
    ["expired", "confirmation_expired", null],
    ["locked", "confirmation_locked", null],
    ["input_changed", "confirmation_input_changed", null],
  ] as const)("refuses %s as %s", async (status, code, attemptsLeft) => {
    vi.mocked(consumeConfirmation).mockResolvedValue({
      status,
      attemptsLeft,
      retryAfterSeconds: status === "locked" ? 3600 : null,
    });
    const claim = await claimConfirmation({ ...call, confirmation });
    expect(claim.ok).toBe(false);
    if (claim.ok) return;
    expect(claim.result).toMatchObject({ status: "error", code });
    expect(claim.result.message).toContain("Nothing was changed");
    expect(claim.result.message).not.toContain(confirmation.code);
    if (status === "wrong_code") {
      expect(claim.result.message).toContain("3 attempts left");
    }
    if (status === "locked") {
      expect(claim.result.retry_after_seconds).toBe(3600);
    }
  });
});

describe("releaseClaim()", () => {
  it("makes the confirmation usable again and never throws", async () => {
    const input = { confirmationId: "c", userId: "u", requestId: "r" };
    expect(await releaseClaim(input)).toBe(true);
    expect(releaseConfirmation).toHaveBeenCalledWith(input);
    vi.mocked(releaseConfirmation).mockRejectedValue(new Error("down"));
    expect(await releaseClaim(input)).toBe(false);
  });
});
