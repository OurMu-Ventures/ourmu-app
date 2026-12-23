import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: "https://partners.example.org" }),
  getServerEnv: () => ({}),
}));
vi.mock("@/lib/mcp/store", () => ({
  McpStoreError: class extends Error {},
  beginToolCall: vi.fn(),
  finishToolCall: vi.fn(),
  revokeGrants: vi.fn(),
  listGrants: vi.fn(),
  createConfirmation: vi.fn(),
  discardConfirmation: vi.fn(),
  consumeConfirmation: vi.fn(),
  releaseConfirmation: vi.fn(),
}));

import { LEGAL_CONTENT_VERSION } from "@/content/legal";
import { buildServerFor } from "@/lib/mcp/server";
import { beginToolCall, finishToolCall } from "@/lib/mcp/store";
import { ALL_TOOL_META, toolMetaFor } from "@/lib/mcp/tools/meta";
import { toolNamed, toolsFor } from "@/lib/mcp/tools/registry";
import { toolAnnotations } from "@/lib/mcp/types";

import { callTool, listTools } from "./helpers/mcp-client";
import { testSession } from "./helpers/mcp-session";

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(beginToolCall).mockResolvedValue({ status: "started", callId: "call-1" });
  vi.mocked(finishToolCall).mockResolvedValue(true);
});

describe("the tool registry", () => {
  it("has a handler for every declared tool and nothing else", () => {
    for (const meta of ALL_TOOL_META) {
      expect(toolNamed(meta.name)?.meta, meta.name).toBe(meta);
    }
    expect(toolsFor("admin")).toHaveLength(ALL_TOOL_META.length);
  });

  it("uses each tool name once", () => {
    const names = ALL_TOOL_META.map((meta) => meta.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("offers a partner only partner tools and an administrator both sets", () => {
    expect(toolMetaFor("investor").every((meta) => meta.role === "partner")).toBe(true);
    expect(toolMetaFor("investor").length).toBeGreaterThan(0);
    expect(toolMetaFor("admin").some((meta) => meta.role === "admin")).toBe(true);
    expect(toolMetaFor("admin")).toHaveLength(ALL_TOOL_META.length);
  });
});

describe("buildServerFor()", () => {
  it("lists a partner's agent the partner tools only, in a stable order", async () => {
    const session = testSession();
    const { tools } = await listTools(() => buildServerFor(session));
    expect(tools.map((tool) => tool.name)).toStrictEqual(
      toolMetaFor("investor").map((meta) => meta.name),
    );
    expect(tools.some((tool) => tool.name.startsWith("admin_"))).toBe(false);
  });

  it("lists an administrator's agent both sets", async () => {
    const session = testSession({ role: "admin" });
    const { tools } = await listTools(() => buildServerFor(session));
    expect(tools.map((tool) => tool.name)).toStrictEqual(
      toolMetaFor("admin").map((meta) => meta.name),
    );
  });

  it("lists every tool with a title, description, annotations and an object schema", async () => {
    const session = testSession({ role: "admin" });
    const { tools } = await listTools(() => buildServerFor(session));
    for (const tool of tools) {
      const meta = toolNamed(tool.name)!.meta;
      expect(tool.title, tool.name).toBe(meta.title);
      expect(tool.description, tool.name).toContain(meta.description);
      expect(tool.annotations, tool.name).toStrictEqual(toolAnnotations(meta));
      expect(tool.inputSchema.type, tool.name).toBe("object");
      const properties = Object.keys(tool.inputSchema.properties ?? {});
      for (const field of Object.keys(meta.inputSchema.shape)) {
        expect(properties, tool.name).toContain(field);
      }
      expect(properties.includes("idempotency_key"), tool.name).toBe(
        meta.kind === "write",
      );
      expect(properties.includes("confirmation"), tool.name).toBe(meta.critical);
      // The wrapper's own fields are always optional.
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain(
        "idempotency_key",
      );
      expect(tool.inputSchema.required ?? [], tool.name).not.toContain("confirmation");
    }
  });

  it("answers a read as JSON text plus the same structured content", async () => {
    const session = testSession();
    const { result } = await callTool(
      () => buildServerFor(session),
      "partner_legal_documents_get",
      {},
    );
    if (!result) throw new Error("no tool result");
    expect(result.isError).toBeUndefined();
    const body = JSON.parse(result.content[0].text!);
    expect(body).toStrictEqual(result.structuredContent);
    expect(body).toMatchObject({
      status: "ok",
      data: { version: LEGAL_CONTENT_VERSION },
    });
    expect(body.data.documents.map((document: { url: string }) => document.url)).toStrictEqual([
      "https://partners.example.org/privacy",
      "https://partners.example.org/terms",
      "https://partners.example.org/risk-disclosure",
    ]);
    expect(beginToolCall).toHaveBeenCalledTimes(1);
    expect(finishToolCall).toHaveBeenCalledTimes(1);
  });

  it("answers bad arguments in the portal's own error shape, not the SDK's", async () => {
    const session = testSession();
    const { result } = await callTool(
      () => buildServerFor(session),
      "partner_rename_investment",
      { investmentId: "not-a-uuid", alias: "x".repeat(81) },
    );
    expect(result?.isError).toBe(true);
    expect(result?.structuredContent).toMatchObject({
      status: "error",
      code: "invalid_input",
      field_errors: {
        investmentId: expect.any(Array),
        alias: expect.any(Array),
      },
    });
    expect(beginToolCall).not.toHaveBeenCalled();
  });

  it("does not let a partner's agent call an administrator tool", async () => {
    const session = testSession();
    const { result, error } = await callTool(
      () => buildServerFor(session),
      "admin_settings_get",
      {},
    );
    expect(result).toBeUndefined();
    expect(error?.message).toContain("not found");
    expect(beginToolCall).not.toHaveBeenCalled();
  });
});
