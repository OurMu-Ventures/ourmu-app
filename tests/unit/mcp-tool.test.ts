import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/mcp/store", () => {
  class McpStoreError extends Error {
    readonly code: string | null;
    constructor(
      readonly rpc: string,
      error: { message?: string; code?: string } | null,
    ) {
      super(error?.message);
      this.code = error?.code ?? null;
    }
  }
  return {
    McpStoreError,
    beginToolCall: vi.fn(),
    finishToolCall: vi.fn(),
    revokeGrants: vi.fn(),
  };
});
vi.mock("@/lib/mcp/step-up", () => ({
  toolInputHash: vi.fn(
    (input: { args: unknown; revision?: string }) =>
      `hash:${JSON.stringify(input.args)}:${input.revision ?? ""}`,
  ),
  requestConfirmation: vi.fn(),
  claimConfirmation: vi.fn(),
  releaseClaim: vi.fn(),
}));

import {
  EFFECT_SIGN_OUT_EVERYWHERE,
  fail,
  ok,
} from "@/lib/commands/result";
import { isAdminCtx, isInvestorCtx } from "@/lib/commands/context";
import { MCP_RESULT_MAX_CHARS } from "@/lib/mcp/limits";
import {
  claimConfirmation,
  releaseClaim,
  requestConfirmation,
} from "@/lib/mcp/step-up";
import {
  beginToolCall,
  finishToolCall,
  McpStoreError,
  revokeGrants,
} from "@/lib/mcp/store";
import {
  cursorOffset,
  invalidCursor,
  decodeCursor,
  defineTool,
  encodeCursor,
  offsetPage,
  pageInput,
  pageLimit,
  pageOf,
  runTool,
  toCallToolResult,
  toolInputSchema,
  toolRegistration,
} from "@/lib/mcp/tool";
import { defineToolMeta } from "@/lib/mcp/types";

import { ADMIN_ID, CLIENT_ID, PARTNER_ID, testSession } from "./helpers/mcp-session";

const UUID = "f0000000-0000-4000-8000-000000000001";
const CODE = "48271935";

const readMeta = defineToolMeta({
  name: "partner_things_list",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List things",
  description: "Lists things.",
  inputSchema: z.object({ ...pageInput, status: z.enum(["open", "closed"]).optional() }),
});
const writeMeta = defineToolMeta({
  name: "partner_thing_save",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 2,
  title: "Save a thing",
  description: "Saves a thing.",
  inputSchema: z.object({ name: z.string().trim().min(1).max(20) }),
});
const criticalMeta = defineToolMeta({
  name: "admin_thing_replace",
  role: "admin",
  kind: "write",
  critical: true,
  emailCount: 1,
  title: "Replace the thing",
  description: "Replaces the thing.",
  inputSchema: z.object({ value: z.string().min(1) }),
});

const handler = vi.fn();
const preview = vi.fn();
const readTool = defineTool(readMeta, { handler });
const writeTool = defineTool(writeMeta, { handler });
const criticalTool = defineTool(criticalMeta, { handler, preview });

const logged = () =>
  JSON.stringify(vi.mocked(console.error).mock.calls) +
  JSON.stringify(vi.mocked(console.log).mock.calls);
const finished = () => vi.mocked(finishToolCall).mock.calls.map((call) => call[0]);

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.mocked(beginToolCall).mockResolvedValue({ status: "started", callId: "call-1" });
  vi.mocked(finishToolCall).mockResolvedValue(true);
  vi.mocked(revokeGrants).mockResolvedValue(1);
  vi.mocked(releaseClaim).mockResolvedValue(true);
  handler.mockReset().mockResolvedValue(ok("Done.", { id: "thing-1" }));
  preview
    .mockReset()
    .mockResolvedValue(ok("Preview.", { summary: "Old to new.", revision: "rev-1" }));
});
afterEach(() => vi.restoreAllMocks());

describe("defineTool()", () => {
  it("needs a preview for a critical tool, and only for one", () => {
    expect(() => defineTool(criticalMeta, { handler })).toThrow("needs a preview");
    expect(() => defineTool(writeMeta, { handler, preview })).toThrow(
      "only a critical tool",
    );
  });
});

describe("what a tool is listed with", () => {
  it("adds idempotency_key to writes and confirmation to critical tools", () => {
    expect(Object.keys(toolInputSchema(readMeta).shape)).toStrictEqual([
      "limit",
      "cursor",
      "status",
    ]);
    expect(Object.keys(toolInputSchema(writeMeta).shape)).toStrictEqual([
      "name",
      "idempotency_key",
    ]);
    expect(Object.keys(toolInputSchema(criticalMeta).shape)).toStrictEqual([
      "value",
      "idempotency_key",
      "confirmation",
    ]);
  });

  it("says in the description that a critical tool needs an emailed code", () => {
    expect(toolRegistration(writeMeta).description).toBe("Saves a thing.");
    expect(toolRegistration(criticalMeta).description).toContain(
      "one-time code emailed to the account holder",
    );
    expect(toolRegistration(criticalMeta).annotations.readOnlyHint).toBe(false);
    expect(toolRegistration(readMeta).annotations.readOnlyHint).toBe(true);
  });
});

describe("runTool(): arguments", () => {
  it("answers invalid_input with the fields, and runs nothing", async () => {
    const result = await runTool(writeTool, testSession(), {
      name: "",
      idempotency_key: "short",
    });
    expect(result).toMatchObject({
      status: "error",
      code: "invalid_input",
      field_errors: { name: expect.any(Array), idempotency_key: expect.any(Array) },
    });
    expect(result.message).toContain("name");
    expect(handler).not.toHaveBeenCalled();
  });

  it("counts and logs a call with bad arguments like any other failed call", async () => {
    // A loop of bad calls must run into the hourly limits and the
    // repeated-failure refusal, and show under recent agent calls.
    const bad = { name: "", confirmation: { id: UUID, code: CODE } };
    await runTool(writeTool, testSession(), {
      ...bad,
      idempotency_key: "key-12345678",
    });
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({
      tool: "partner_thing_save",
      kind: "write",
      // The raw arguments, without the wrapper's own two fields.
      inputHash: 'hash:{"name":""}:',
      // Never replayable, and no emails reserved.
      idempotencyKey: null,
      directEmails: 0,
    });
    expect(finished()[0]).toMatchObject({
      callId: "call-1",
      outcome: "error",
      errorCode: "invalid_input",
      retryable: false,
    });
    expect(JSON.stringify(finished()[0])).not.toContain(CODE);

    // Reads are counted too.
    vi.mocked(beginToolCall).mockClear();
    await runTool(readTool, testSession(), { limit: 1000 });
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({
      kind: "read",
      inputHash: null,
      sessionId: testSession().actor.sessionId,
    });
    expect(finished()[1]).toMatchObject({ errorCode: "invalid_input" });
  });

  it("answers a looping bad call with the limit it ran into", async () => {
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "refused",
      code: "repeated_failure",
      retryAfterSeconds: 480,
    });
    expect(await runTool(writeTool, testSession(), { name: "" })).toMatchObject({
      status: "error",
      code: "repeated_failure",
      retry_after_seconds: 480,
    });
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "refused",
      code: "rate_limited_calls",
      retryAfterSeconds: 1200,
    });
    expect(await runTool(readTool, testSession(), { limit: 1000 })).toMatchObject({
      code: "rate_limited",
    });
    expect(finishToolCall).not.toHaveBeenCalled();
  });

  it("still says what is wrong with the arguments when the call log is down", async () => {
    vi.mocked(beginToolCall).mockRejectedValue(new Error("down"));
    expect(await runTool(writeTool, testSession(), { name: "" })).toMatchObject({
      code: "invalid_input",
    });
  });

  it("treats missing or non-object arguments as empty", async () => {
    expect(await runTool(readTool, testSession(), undefined)).toMatchObject({
      status: "ok",
    });
    expect(await runTool(writeTool, testSession(), "nope")).toMatchObject({
      code: "invalid_input",
    });
  });

  it("hands the handler parsed input without the wrapper's own fields", async () => {
    await runTool(writeTool, testSession(), {
      name: "  Boat  ",
      idempotency_key: "key-12345678",
      confirmation: { id: UUID, code: CODE },
      unknown: "dropped",
    });
    expect(handler.mock.calls[0][1]).toStrictEqual({ name: "Boat" });
  });

  it("rejects a malformed confirmation on a critical tool without echoing it", async () => {
    const result = await runTool(criticalTool, testSession({ role: "admin" }), {
      value: "x",
      confirmation: { id: UUID, code: "12" },
    });
    expect(result).toMatchObject({
      code: "invalid_input",
      field_errors: { confirmation: expect.any(Array) },
    });
    expect(preview).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(beginToolCall).mock.calls)).not.toContain('"12"');
    expect(JSON.stringify(finished())).not.toContain('"12"');
  });
});

describe("runTool(): who may call", () => {
  it("refuses an administrator tool for a partner", async () => {
    expect(
      await runTool(criticalTool, testSession(), { value: "x" }),
    ).toMatchObject({ status: "error", code: "forbidden" });
    expect(preview).not.toHaveBeenCalled();
    expect(finished()[0]).toMatchObject({ outcome: "error", errorCode: "forbidden" });
  });

  it("refuses administrator tools when two-factor approval is stale", async () => {
    const result = await runTool(
      criticalTool,
      testSession({ role: "admin", mfa: false }),
      { value: "x" },
    );
    expect(result).toMatchObject({ status: "error", code: "mfa_stale" });
    expect(result.message).toContain("connect this agent again");
    expect(preview).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    // Counted and logged, so an agent looping on administrator tools is
    // bounded and visible; never replayable, and no code email reserved.
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({
      userId: ADMIN_ID,
      tool: "admin_thing_replace",
      kind: "write",
      idempotencyKey: null,
      directEmails: 0,
    });
    expect(finished()[0]).toMatchObject({ outcome: "error", errorCode: "mfa_stale" });
  });

  it("lets an administrator with stale two-factor use partner tools, as a partner", async () => {
    const session = testSession({ role: "admin", mfa: false });
    expect(await runTool(readTool, session, {})).toMatchObject({ status: "ok" });
    const ctx = handler.mock.calls[0][0];
    expect(isInvestorCtx(ctx)).toBe(true);
    expect(isAdminCtx(ctx)).toBe(false);
  });

  it("gives administrator tools an administrator context", async () => {
    vi.mocked(claimConfirmation).mockResolvedValue({ ok: true, confirmationId: UUID });
    await runTool(criticalTool, testSession({ role: "admin" }), {
      value: "x",
      confirmation: { id: UUID, code: CODE },
    });
    expect(isAdminCtx(handler.mock.calls[0][0])).toBe(true);
  });
});

describe("runTool(): limits, idempotency and the call log", () => {
  it("begins a read with no hash, key or emails", async () => {
    await runTool(readTool, testSession(), { status: "open" });
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({
      userId: PARTNER_ID,
      clientId: CLIENT_ID,
      tool: "partner_things_list",
      kind: "read",
      inputHash: null,
      idempotencyKey: null,
      directEmails: 0,
    });
  });

  it("begins a write with its input hash, key and worst-case emails", async () => {
    await runTool(writeTool, testSession(), {
      name: "Boat",
      idempotency_key: "key-12345678",
    });
    const begun = vi.mocked(beginToolCall).mock.calls[0][0];
    expect(begun).toMatchObject({
      kind: "write",
      inputHash: 'hash:{"name":"Boat"}:',
      idempotencyKey: "key-12345678",
      directEmails: 2,
    });
    expect(begun.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("gives the handler the call's request id first, then records linked ids", async () => {
    handler.mockImplementation(async (ctx) => {
      const first = ctx.newRequestId();
      const second = ctx.newRequestId();
      return ok("Done.", { first, second });
    });
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    const begun = vi.mocked(beginToolCall).mock.calls[0][0];
    expect(result).toMatchObject({ data: { first: begun.requestId } });
    const { second } = (result as { data: { second: string } }).data;
    expect(second).not.toBe(begun.requestId);
    expect(finished()[0]).toMatchObject({
      callId: "call-1",
      userId: PARTNER_ID,
      outcome: "ok",
      linkedRequestIds: [second],
    });
    expect(handler.mock.calls[0][2]).toStrictEqual({
      requestId: begun.requestId,
      tool: "partner_thing_save",
      confirmed: false,
      linkRequestId: expect.any(Function),
    });
  });

  it("records a request id the command took from its input against the call", async () => {
    // A database function that writes its audit rows under the caller's own
    // request id (the deposit allocation) is attributed through this.
    const own = "a1000000-0000-4000-8000-00000000000a";
    handler.mockImplementation(async (ctx, _input, call) => {
      const second = (ctx.newRequestId(), ctx.newRequestId());
      call.linkRequestId(own);
      call.linkRequestId(own);
      call.linkRequestId(call.requestId);
      call.linkRequestId("not-a-request-id");
      return ok("Done.", { second });
    });
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    const { second } = (result as { data: { second: string } }).data;
    expect(finished()[0].linkedRequestIds).toStrictEqual([own, second]);
  });

  it("gives a command that changes data no abort signal, and a read the request's", async () => {
    // A dropped connection must not stop a command between two writes.
    const controller = new AbortController();
    const writing = testSession({ signal: controller.signal });
    await runTool(writeTool, writing, { name: "Boat" });
    expect(writing.contextSignals).toStrictEqual([undefined]);
    expect(handler.mock.calls[0][0].signal).toBeUndefined();
    // The wrapper's own bookkeeping before the command may still be stopped.
    expect(vi.mocked(beginToolCall).mock.calls[0][1]).toBe(controller.signal);

    const reading = testSession({ signal: controller.signal });
    await runTool(readTool, reading, {});
    expect(reading.contextSignals).toStrictEqual([controller.signal]);
    expect(handler.mock.calls[1][0].signal).toBe(controller.signal);
  });

  it.each([
    ["agent_access_off", "agent_access_off", null],
    ["grant_missing", "grant_missing", null],
    ["rate_limited_calls", "rate_limited", 1200],
    ["rate_limited_writes", "rate_limited", 600],
    ["idempotency_conflict", "idempotency_conflict", null],
    ["idempotency_in_progress", "idempotency_in_progress", 90],
    ["idempotency_unknown", "idempotency_unknown", null],
    ["repeated_failure", "repeated_failure", 480],
    ["email_budget_user_day", "email_budget_exhausted", 7200],
    ["email_budget_day", "email_budget_exhausted", 7200],
    ["email_budget_month", "email_budget_exhausted", 86400],
  ] as const)("maps the refusal %s to %s", async (code, expected, retryAfter) => {
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "refused",
      code,
      retryAfterSeconds: retryAfter,
    });
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(result).toMatchObject({ status: "error", code: expected });
    if (retryAfter) expect(result).toMatchObject({ retry_after_seconds: retryAfter });
    else expect(result).not.toHaveProperty("retry_after_seconds");
    expect(handler).not.toHaveBeenCalled();
    expect(finishToolCall).not.toHaveBeenCalled();
  });

  it("tells a looping agent to stop and ask the person", async () => {
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "refused",
      code: "repeated_failure",
      retryAfterSeconds: 480,
    });
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(result.message).toContain("Stop");
    expect(result.message).toContain("in about 8 minutes");
  });

  it("replays the first outcome of an idempotency key without acting again", async () => {
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "replay",
      callId: "call-2",
      original: {
        callId: "call-1",
        requestId: UUID,
        outcome: "ok",
        errorCode: null,
        resultRef: { status: "ok", message: "Done.", data: { id: "thing-1" } },
        finishedAt: null,
      },
    });
    expect(
      await runTool(writeTool, testSession(), {
        name: "Boat",
        idempotency_key: "key-12345678",
      }),
    ).toStrictEqual({
      status: "ok",
      message: "Done.",
      data: { id: "thing-1" },
      replayed: true,
    });
    expect(handler).not.toHaveBeenCalled();
    expect(finishToolCall).not.toHaveBeenCalled();
  });

  it("replays a stored error, and a success whose details were not kept", async () => {
    const original = {
      callId: "call-1",
      requestId: UUID,
      finishedAt: null,
    };
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "replay",
      callId: "call-2",
      original: {
        ...original,
        outcome: "error",
        errorCode: "name_taken",
        resultRef: { status: "error", code: "name_taken", message: "Taken." },
      },
    });
    expect(await runTool(writeTool, testSession(), { name: "Boat" })).toStrictEqual({
      status: "error",
      code: "name_taken",
      message: "Taken.",
      replayed: true,
    });
    vi.mocked(beginToolCall).mockResolvedValue({
      status: "replay",
      callId: "call-2",
      original: {
        ...original,
        outcome: "ok",
        errorCode: null,
        resultRef: { omitted: "too_large" },
      },
    });
    const kept = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(kept).toMatchObject({ status: "ok", data: null, replayed: true });
    expect(kept.message).toContain("details were not kept");
  });

  it("answers internal_error with a reference when the call cannot be started", async () => {
    vi.mocked(beginToolCall).mockRejectedValue(
      new McpStoreError("mcp_begin_tool_call", { code: "XX000", message: "boom" }),
    );
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(result).toMatchObject({ status: "error", code: "internal_error" });
    expect((result as { reference: string }).reference).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.message).toContain("Nothing was changed");
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("runTool(): results", () => {
  it("returns the command's success and stores it for replay", async () => {
    expect(await runTool(writeTool, testSession(), { name: "Boat" })).toStrictEqual({
      status: "ok",
      message: "Done.",
      data: { id: "thing-1" },
    });
    expect(finished()[0]).toMatchObject({
      outcome: "ok",
      errorCode: null,
      retryable: false,
      resultRef: { status: "ok", message: "Done.", data: { id: "thing-1" } },
      emailsSent: null,
    });
  });

  it("never sends or stores GUI-only values", async () => {
    handler.mockResolvedValue(
      ok(
        "Invitation created.",
        { id: "inv-1" },
        {
          webOnly: {
            sensitiveAction: { url: "https://portal/apply/SECRET-TOKEN", label: "Copy" },
          },
        },
      ),
    );
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(JSON.stringify(result)).not.toContain("SECRET-TOKEN");
    expect(JSON.stringify(finished())).not.toContain("SECRET-TOKEN");
    expect(result).not.toHaveProperty("webOnly");
  });

  it("maps a command failure to an error with its code, fields and reference", async () => {
    handler.mockResolvedValue(
      fail("name_taken", "That name is taken.", {
        fieldErrors: { name: ["Taken"] },
        reference: "ref-1",
      }),
    );
    expect(await runTool(writeTool, testSession(), { name: "Boat" })).toStrictEqual({
      status: "error",
      code: "name_taken",
      message: "That name is taken.",
      field_errors: { name: ["Taken"] },
      reference: "ref-1",
    });
    expect(finished()[0]).toMatchObject({
      outcome: "error",
      errorCode: "name_taken",
      retryable: false,
      emailsSent: null,
    });
  });

  it("marks a retryable failure so the same key runs again, and hands back its emails", async () => {
    handler.mockResolvedValue(fail("busy", "Try again.", { retryable: true }));
    await runTool(writeTool, testSession(), { name: "Boat" });
    expect(finished()[0]).toMatchObject({
      outcome: "error",
      retryable: true,
      emailsSent: 0,
    });
  });

  it("turns a thrown error into internal_error without leaking its message", async () => {
    handler.mockRejectedValue(new Error("duplicate key value (secret@example.com)"));
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(result).toMatchObject({ status: "error", code: "internal_error" });
    expect(result.message).toContain("may or may not have been applied");
    expect(JSON.stringify(result)).not.toContain("secret@example.com");
    expect(logged()).not.toContain("secret@example.com");
    expect(finished()[0]).toMatchObject({
      outcome: "error",
      errorCode: "internal_error",
      retryable: false,
    });
  });

  it("still answers when the call log cannot be written", async () => {
    vi.mocked(finishToolCall).mockRejectedValue(new Error("down"));
    expect(await runTool(writeTool, testSession(), { name: "Boat" })).toMatchObject({
      status: "ok",
    });
  });

  it("refuses an oversized read with a narrow-your-query error", async () => {
    handler.mockResolvedValue(ok("Rows.", { rows: "x".repeat(MCP_RESULT_MAX_CHARS) }));
    const result = await runTool(readTool, testSession(), {});
    expect(result).toMatchObject({ status: "error", code: "result_too_large" });
    expect(result.message).toContain("Narrow the query");
    expect(JSON.stringify(result).length).toBeLessThan(1000);
  });

  it("reports an oversized write as done, without the details", async () => {
    handler.mockResolvedValue(ok("Saved.", { rows: "x".repeat(MCP_RESULT_MAX_CHARS) }));
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(result).toMatchObject({ status: "ok", data: null });
    expect(result.message).toContain("too large to return");
    expect(finished()[0]).toMatchObject({ outcome: "ok" });
  });

  it("keeps links and sensitive data out of the call log", async () => {
    const tool = defineTool(writeMeta, {
      handler: async () => ok("Ready.", { url: "https://files/signed?token=SIGNED" }),
      links: (data) => [{ uri: data.url, name: "Receipt", mimeType: "application/pdf" }],
      sensitiveResult: true,
    });
    const result = await runTool(tool, testSession(), { name: "Boat" });
    expect(result).toMatchObject({
      status: "ok",
      links: [{ uri: "https://files/signed?token=SIGNED", name: "Receipt" }],
    });
    expect(JSON.stringify(finished())).not.toContain("SIGNED");
    expect(finished()[0].resultRef).toStrictEqual({
      status: "ok",
      message: "Ready.",
      data_omitted: true,
    });
    expect(toCallToolResult(result).content[1]).toStrictEqual({
      type: "resource_link",
      uri: "https://files/signed?token=SIGNED",
      name: "Receipt",
      mimeType: "application/pdf",
    });
  });

  it("ends every agent's access when the command asks for a global sign-out", async () => {
    handler.mockResolvedValue(
      ok("Account closure requested.", null, {
        effects: [EFFECT_SIGN_OUT_EVERYWHERE, "something_else"],
      }),
    );
    const result = await runTool(writeTool, testSession(), { name: "Boat" });
    expect(result).toMatchObject({
      status: "ok",
      effects: ["agent_access_ended", "something_else"],
    });
    expect(vi.mocked(revokeGrants).mock.calls[0][0]).toMatchObject({
      actorId: PARTNER_ID,
      userId: PARTNER_ID,
      clientId: null,
      adminAal2: false,
    });
  });
});

describe("runTool(): critical tools", () => {
  const admin = () => testSession({ role: "admin" });
  const required = {
    status: "confirmation_required" as const,
    confirmation_id: UUID,
    method: "email_code" as const,
    summary: "Old to new.",
    expires_at: "2026-12-23T12:10:00.000Z",
    message: "Nothing has changed yet.",
  };

  it("first call: previews, asks for a code and changes nothing", async () => {
    vi.mocked(requestConfirmation).mockResolvedValue(required);
    const session = admin();
    const result = await runTool(criticalTool, session, {
      value: "new",
      idempotency_key: "key-12345678",
    });
    expect(result).toStrictEqual(required);
    expect(handler).not.toHaveBeenCalled();
    // Counted as a write, but with no key and no reserved emails.
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({
      kind: "write",
      idempotencyKey: null,
      directEmails: 0,
    });
    expect(vi.mocked(requestConfirmation).mock.calls[0][0]).toMatchObject({
      tool: "admin_thing_replace",
      args: { value: "new" },
      preview: { summary: "Old to new.", revision: "rev-1" },
    });
    // Never stored as an outcome that could be replayed.
    expect(finished()[0]).toMatchObject({
      outcome: "confirmation_required",
      resultRef: null,
    });
    expect(session.contexts).toStrictEqual([
      { role: "admin", confirmationConsumed: false },
    ]);
  });

  it("first call: a summary too long for the email is refused plainly, with no code", async () => {
    preview.mockResolvedValue(
      ok("Preview.", { summary: "x".repeat(4001), revision: "rev-1" }),
    );
    const result = await runTool(criticalTool, admin(), { value: "new" });
    expect(result).toMatchObject({
      status: "error",
      code: "confirmation_summary_too_long",
    });
    expect(result.message).toContain("Nothing was changed");
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();

    preview.mockResolvedValue(
      ok("Preview.", { summary: "x".repeat(4000), revision: "rev-1" }),
    );
    vi.mocked(requestConfirmation).mockResolvedValue(required);
    expect(await runTool(criticalTool, admin(), { value: "new" })).toMatchObject({
      status: "confirmation_required",
    });
  });

  it.each([
    [
      "the pre-read",
      () => preview.mockRejectedValue(new Error("connection reset")),
      {},
    ],
    [
      "creating the code",
      () =>
        vi.mocked(requestConfirmation).mockRejectedValue(
          new McpStoreError("mcp_create_confirmation", { code: "XX000", message: "boom" }),
        ),
      {},
    ],
    [
      "checking the code",
      () => vi.mocked(claimConfirmation).mockRejectedValue(new Error("down")),
      { confirmation: { id: UUID, code: CODE } },
    ],
  ])(
    "a failure in %s says nothing was changed and may be retried under the same key",
    async (_label, arrange, extra) => {
      arrange();
      const result = await runTool(criticalTool, admin(), {
        value: "new",
        idempotency_key: "key-12345678",
        ...extra,
      });
      expect(result).toMatchObject({ status: "error", code: "internal_error" });
      expect(result.message).toContain("Nothing was changed");
      expect(result.message).not.toContain("may or may not");
      expect((result as { reference: string }).reference).toMatch(/^[0-9a-f-]{36}$/);
      expect(handler).not.toHaveBeenCalled();
      // Retryable: not replayed for the key, not counted as a repeated
      // failure, and any reserved emails are handed back.
      expect(finished()[0]).toMatchObject({ outcome: "error", retryable: true });
      if ("confirmation" in extra) expect(finished()[0].emailsSent).toBe(0);
    },
  );

  it("a failure after the code was consumed but before the command keeps the code usable", async () => {
    vi.mocked(claimConfirmation).mockResolvedValue({ ok: true, confirmationId: UUID });
    const session = admin();
    const contextFor = session.contextFor.bind(session);
    let asked = 0;
    session.contextFor = ((role, call) => {
      asked += 1;
      if (asked === 2) throw new Error("context failed");
      return contextFor(role, call);
    }) as typeof session.contextFor;
    const result = await runTool(criticalTool, session, {
      value: "new",
      confirmation: { id: UUID, code: CODE },
    });
    expect(result.message).toContain("Nothing was changed");
    expect(handler).not.toHaveBeenCalled();
    expect(finished()[0]).toMatchObject({ retryable: true });
    expect(releaseClaim).toHaveBeenCalledWith(
      expect.objectContaining({ confirmationId: UUID }),
    );
  });

  it("first call: a failed pre-read is reported and no code is sent", async () => {
    preview.mockResolvedValue(fail("thing_missing", "There is no such thing."));
    const result = await runTool(criticalTool, admin(), { value: "new" });
    expect(result).toMatchObject({ status: "error", code: "thing_missing" });
    expect(requestConfirmation).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("first call: when no code can be sent the failure may be retried", async () => {
    vi.mocked(requestConfirmation).mockResolvedValue({
      status: "error",
      code: "confirmation_unavailable",
      message: "No more codes today.",
      retry_after_seconds: 3600,
    });
    const result = await runTool(criticalTool, admin(), { value: "new" });
    expect(result).toMatchObject({ code: "confirmation_unavailable" });
    expect(finished()[0]).toMatchObject({ outcome: "error", retryable: true });
  });

  it("second call: consumes the code, then runs with the key and the emails", async () => {
    const expectedState = { id: UUID };
    preview.mockResolvedValue(
      ok("Preview.", {
        summary: "Old to new.",
        revision: "rev-1",
        expectedState,
      }),
    );
    vi.mocked(claimConfirmation).mockResolvedValue({
      ok: true,
      confirmationId: UUID,
    });
    const session = admin();
    const result = await runTool(criticalTool, session, {
      value: "new",
      idempotency_key: "key-12345678",
      confirmation: { id: UUID, code: CODE },
    });
    expect(result).toMatchObject({ status: "ok" });
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({
      idempotencyKey: "key-12345678",
      directEmails: 1,
      inputHash: 'hash:{"value":"new"}:',
    });
    expect(vi.mocked(claimConfirmation).mock.calls[0][0]).toMatchObject({
      args: { value: "new" },
      preview: { revision: "rev-1" },
      confirmation: { id: UUID, code: CODE },
    });
    expect(handler.mock.calls[0][1]).toStrictEqual({ value: "new" });
    expect(handler.mock.calls[0][2]).toMatchObject({
      confirmed: true,
      confirmedState: expectedState,
    });
    expect(await handler.mock.calls[0][0].sessionFresh()).toBe(true);
    expect(session.contexts).toStrictEqual([
      { role: "admin", confirmationConsumed: false },
      { role: "admin", confirmationConsumed: true },
    ]);
    expect(releaseClaim).not.toHaveBeenCalled();
  });

  it("second call: a rejected code runs nothing and is never replayable", async () => {
    vi.mocked(claimConfirmation).mockResolvedValue({
      ok: false,
      result: {
        status: "error",
        code: "confirmation_invalid",
        message: "That code is not correct.",
      },
    });
    const result = await runTool(criticalTool, admin(), {
      value: "new",
      confirmation: { id: UUID, code: CODE },
    });
    expect(result).toMatchObject({ status: "error", code: "confirmation_invalid" });
    expect(handler).not.toHaveBeenCalled();
    expect(finished()[0]).toMatchObject({
      outcome: "confirmation_rejected",
      errorCode: "confirmation_invalid",
      emailsSent: 0,
    });
  });

  it("second call: a retryable failure releases the code for another try", async () => {
    vi.mocked(claimConfirmation).mockResolvedValue({ ok: true, confirmationId: UUID });
    handler.mockResolvedValue(fail("busy", "Try again.", { retryable: true }));
    await runTool(criticalTool, admin(), {
      value: "new",
      confirmation: { id: UUID, code: CODE },
    });
    const begun = vi.mocked(beginToolCall).mock.calls[0][0];
    expect(releaseClaim).toHaveBeenCalledWith({
      confirmationId: UUID,
      userId: ADMIN_ID,
      requestId: begun.requestId,
    });
  });

  it("second call: a final failure leaves the code used", async () => {
    vi.mocked(claimConfirmation).mockResolvedValue({ ok: true, confirmationId: UUID });
    handler.mockResolvedValue(fail("refused", "Not allowed."));
    await runTool(criticalTool, admin(), {
      value: "new",
      confirmation: { id: UUID, code: CODE },
    });
    expect(releaseClaim).not.toHaveBeenCalled();
  });

  it("asks for a code only when isCritical says this call needs one", async () => {
    const tool = defineTool(criticalMeta, {
      handler,
      preview,
      isCritical: (input) => input.value === "sign",
    });
    expect(await runTool(tool, admin(), { value: "plain" })).toMatchObject({
      status: "ok",
    });
    expect(preview).not.toHaveBeenCalled();
    expect(vi.mocked(beginToolCall).mock.calls[0][0]).toMatchObject({ directEmails: 1 });
    vi.mocked(requestConfirmation).mockResolvedValue(required);
    expect(await runTool(tool, admin(), { value: "sign" })).toMatchObject({
      status: "confirmation_required",
    });
  });

  it("never writes the code to the call log or to a log line", async () => {
    vi.mocked(claimConfirmation).mockResolvedValue({ ok: true, confirmationId: UUID });
    handler.mockRejectedValue(new Error("boom"));
    await runTool(criticalTool, admin(), {
      value: "new",
      confirmation: { id: UUID, code: CODE },
    });
    const everything =
      JSON.stringify(vi.mocked(beginToolCall).mock.calls) +
      JSON.stringify(finished()) +
      JSON.stringify(handler.mock.calls.map((call) => [call[1], call[2]])) +
      logged();
    expect(everything).not.toContain(CODE);
  });
});

describe("toCallToolResult()", () => {
  it("sends the JSON as text and as structured content", () => {
    const result = { status: "ok" as const, message: "Done.", data: { a: 1 } };
    expect(toCallToolResult(result)).toStrictEqual({
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    });
  });
  it("states every time in East Africa Time, in the text and the structured content", () => {
    const sent = toCallToolResult({
      status: "ok",
      message: "Done.",
      data: { cycle: { opens_at: "2026-12-20T21:00:00+00:00" } },
    });
    const data = { cycle: { opens_at: "2026-12-21T00:00:00+03:00" } };
    expect(sent.structuredContent).toMatchObject({ data });
    expect(JSON.parse((sent.content[0] as { text: string }).text)).toMatchObject({
      data,
    });
    expect(
      toCallToolResult({
        status: "confirmation_required",
        confirmation_id: "c",
        method: "email_code",
        summary: "Change.",
        expires_at: "2026-12-31T22:00:00.000Z",
        message: "Enter the code.",
      }).structuredContent,
    ).toMatchObject({ expires_at: "2027-01-01T01:00:00+03:00" });
  });
  it("flags errors", () => {
    expect(
      toCallToolResult({ status: "error", code: "x", message: "No." }).isError,
    ).toBe(true);
  });
});

describe("pagination helpers", () => {
  it("limits pages to 100 rows", () => {
    const schema = z.object(pageInput);
    expect(schema.safeParse({ limit: 100 }).success).toBe(true);
    expect(schema.safeParse({ limit: 101 }).success).toBe(false);
    expect(schema.safeParse({ limit: 0 }).success).toBe(false);
    expect(pageLimit({})).toBe(25);
    expect(pageLimit({ limit: 500 })).toBe(100);
    expect(pageLimit({}, 250)).toBe(100);
  });

  it("round-trips an opaque cursor and ignores a forged one", () => {
    const cursor = encodeCursor({ at: "2026-12-01T00:00:00Z", id: "row-9" });
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(cursor)).toStrictEqual({
      at: "2026-12-01T00:00:00Z",
      id: "row-9",
    });
    expect(decodeCursor("not-a-cursor")).toBeNull();
    expect(decodeCursor(Buffer.from("[1]").toString("base64url"))).toBeNull();
    expect(
      decodeCursor(Buffer.from('{"a":{"b":1}}').toString("base64url")),
    ).toBeNull();
    expect(decodeCursor(undefined)).toBeNull();
  });

  it("tells a missing cursor (first page) from one it cannot read (an error)", () => {
    expect(cursorOffset(undefined)).toBe(0);
    expect(cursorOffset(encodeCursor({ offset: 50 }))).toBe(50);
    // Cut short, altered, or another tool's: never a silent restart at page one.
    expect(cursorOffset(encodeCursor({ offset: 50 }).slice(0, -3))).toBeNull();
    expect(cursorOffset(encodeCursor({ offset: -1 }))).toBeNull();
    expect(cursorOffset(encodeCursor({ offset: 1.5 }))).toBeNull();
    expect(cursorOffset(encodeCursor({ at: "2026-12-01", id: "row-9" }))).toBeNull();
    expect(cursorOffset("junk")).toBeNull();
    expect(invalidCursor()).toMatchObject({
      ok: false,
      code: "invalid_cursor",
      fieldErrors: { cursor: expect.any(Array) },
    });
    expect(invalidCursor().message).toContain("next_cursor");
  });

  it("turns limit + 1 rows into a page with a next cursor", () => {
    const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];
    const page = pageOf(rows, 2, (row) => ({ id: row.id }));
    expect(page.items).toStrictEqual([{ id: "a" }, { id: "b" }]);
    expect(decodeCursor(page.next_cursor!)).toStrictEqual({ id: "b" });
    expect(pageOf(rows, 3, (row) => ({ id: row.id }))).toStrictEqual({
      items: rows,
      next_cursor: null,
    });
    expect(cursorOffset(offsetPage(rows, 2, 10).next_cursor!)).toBe(12);
  });
});
