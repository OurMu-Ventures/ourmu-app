import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  MCP_TOOL_DESCRIPTION_MAX_LENGTH,
  MCP_TOOL_NAME_MAX_LENGTH,
  MCP_TOOLS_LIST_MAX_BYTES,
} from "@/lib/mcp/limits";
import { buildServerFor } from "@/lib/mcp/server";
import { ALL_TOOL_META } from "@/lib/mcp/tools/meta";
import { toolMetaProblems } from "@/lib/mcp/types";

import { listTools } from "./helpers/mcp-client";
import { testSession } from "./helpers/mcp-session";

// Every connected client loads the whole tool list into its model's context
// on each session, so its size is a cost every user pays. These limits keep
// it small enough to stay useful (design 9.7). If a test here fails, shorten
// descriptions, drop `.describe()` text that repeats the description, or
// merge read tools into one list/get pair with filters; do not raise the
// limits.

describe("tools/list budget", () => {
  it("stays within 60 KB for a partner's agent", async () => {
    const session = testSession();
    const { bytes, tools } = await listTools(() => buildServerFor(session));
    expect(tools.length).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(MCP_TOOLS_LIST_MAX_BYTES.partner);
  });

  it("stays within 120 KB for an administrator's agent", async () => {
    const session = testSession({ role: "admin" });
    const { bytes, tools } = await listTools(() => buildServerFor(session));
    expect(tools.length).toBe(ALL_TOOL_META.length);
    expect(bytes).toBeLessThanOrEqual(MCP_TOOLS_LIST_MAX_BYTES.admin);
  });

  it("keeps the limits at the agreed sizes", () => {
    expect(MCP_TOOLS_LIST_MAX_BYTES).toStrictEqual({ partner: 60_000, admin: 120_000 });
    expect(MCP_TOOL_DESCRIPTION_MAX_LENGTH).toBe(300);
    expect(MCP_TOOL_NAME_MAX_LENGTH).toBe(64);
  });

  it.each(ALL_TOOL_META.map((meta) => [meta.name, meta] as const))(
    "%s has a short name, a short description and valid metadata",
    (_, meta) => {
      expect(meta.name.length).toBeLessThanOrEqual(64);
      expect(meta.description.length).toBeLessThanOrEqual(300);
      expect(toolMetaProblems(meta)).toStrictEqual([]);
    },
  );

  it("lists descriptions no longer than the limit plus the critical-tool note", async () => {
    const session = testSession({ role: "admin" });
    const { tools } = await listTools(() => buildServerFor(session));
    for (const tool of tools) {
      expect(tool.name.length, tool.name).toBeLessThanOrEqual(64);
      expect(tool.description!.length, tool.name).toBeLessThanOrEqual(300 + 140);
      expect(tool).not.toHaveProperty("outputSchema");
    }
  });
});
