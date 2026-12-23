import { McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  enabled: true,
  events: [] as string[],
  authenticate: vi.fn(),
  build: vi.fn(),
}));
vi.mock("@/lib/env", () => ({
  getMcpEnv: () => ({
    enabled: state.enabled,
    adminGrantMaxAgeDays: 30,
    trustedRedirectHosts: [],
  }),
}));
vi.mock("@/lib/mcp/auth", () => ({
  authenticateMcpRequest: (...args: unknown[]) => state.authenticate(...args),
}));
vi.mock("@/lib/mcp/server", () => ({
  buildServerFor: (...args: unknown[]) => state.build(...args),
}));

import * as route from "@/app/api/mcp/route";
import { DELETE, GET, POST } from "@/app/api/mcp/route";
import {
  MCP_IN_PROGRESS_SECONDS,
  MCP_ROUTE_MAX_DURATION_SECONDS,
} from "@/lib/mcp/limits";
import { config as proxyConfig } from "@/proxy";

const URL_ = "https://partners.example.test/api/mcp";
const MODERN = "2026-07-28";
const session = { actor: { userId: "user-1", clientId: "client-1" } };

/** A real SDK server with one slow tool, so the transport is exercised for real. */
function server() {
  const mcp = new McpServer({ name: "test", version: "1.0.0" });
  mcp.registerTool(
    "partner_echo",
    { description: "Echo.", inputSchema: z.object({ text: z.string() }) },
    async ({ text }) => {
      state.events.push("tool started");
      await new Promise((resolve) => setTimeout(resolve, 60));
      state.events.push("tool finished");
      return { content: [{ type: "text", text }] };
    },
  );
  return mcp;
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request(URL_, {
      method: "POST",
      headers: {
        authorization: "Bearer token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );
}

const legacyCall = (id: number, text = "hello") => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "partner_echo", arguments: { text } },
});

beforeEach(() => {
  state.enabled = true;
  state.events = [];
  state.authenticate.mockReset().mockResolvedValue({ ok: true, session });
  state.build.mockReset().mockImplementation(() => server());
});

describe("/api/mcp", () => {
  it("exports only the handlers and segment settings, with the agreed duration", () => {
    expect(Object.keys(route).sort()).toEqual([
      "DELETE",
      "GET",
      "POST",
      "dynamic",
      "maxDuration",
    ]);
    expect(route.dynamic).toBe("force-dynamic");
    expect(route.maxDuration).toBe(MCP_ROUTE_MAX_DURATION_SECONDS);
    // A call still running must outlive the route before a retry may assume it is lost.
    expect(MCP_IN_PROGRESS_SECONDS).toBeGreaterThan(route.maxDuration);
  });

  it("returns the refusal of the auth module untouched and builds no server", async () => {
    const refusal = Response.json(
      { error: "invalid_token" },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": 'Bearer resource_metadata="https://x.test/m"',
        },
      },
    );
    state.authenticate.mockResolvedValue({
      ok: false,
      reason: "invalid_token",
      response: refusal,
    });
    const response = await post(legacyCall(1));
    expect(response).toBe(refusal);
    expect(state.build).not.toHaveBeenCalled();
  });

  it("hands the verified caller, and never the bearer token, to the server", async () => {
    const response = await post(legacyCall(1));
    expect(response.status).toBe(200);
    expect(state.authenticate).toHaveBeenCalledOnce();
    expect(state.build).toHaveBeenCalledExactlyOnceWith(session);
  });

  it("waits for a 2025-era tool call to finish before it answers", async () => {
    const response = await post(legacyCall(7));
    state.events.push("route returned");
    expect(state.events).toEqual([
      "tool started",
      "tool finished",
      "route returned",
    ]);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const text = await response.text();
    expect(text).toContain('"id":7');
    expect(text).toContain("hello");
  });

  it("answers a current-protocol request as finished JSON", async () => {
    const response = await post(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "partner_echo",
          arguments: { text: "modern" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        "mcp-protocol-version": MODERN,
        "mcp-method": "tools/call",
        "mcp-name": "partner_echo",
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(JSON.stringify(await response.json())).toContain("modern");
    expect(state.events).toEqual(["tool started", "tool finished"]);
  });

  it("refuses a change-notification stream at once instead of holding the function open", async () => {
    const started = Date.now();
    const response = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "subscriptions/listen",
        params: {
          notifications: { toolsListChanged: true },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      { "mcp-protocol-version": MODERN, "mcp-method": "subscriptions/listen" },
    );
    const text = await response.text();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(text).toContain("Subscription limit reached");
  });

  it("refuses a batch with more than one tool call", async () => {
    const response = await post([legacyCall(1), legacyCall(2)]);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error: { code: -32600, message: "Send one tools/call per request." },
    });
    expect(state.build).not.toHaveBeenCalled();
    expect(state.events).toEqual([]);
  });

  it("refuses an oversized body before building a server", async () => {
    const declared = await post(legacyCall(1), {
      "content-length": String(5 * 1024 * 1024),
    });
    expect(declared.status).toBe(413);
    const actual = await post(`{"padding":"${"x".repeat(4 * 1024 * 1024)}"}`);
    expect(actual.status).toBe(413);
    expect(state.build).not.toHaveBeenCalled();
  });

  it("offers no session stream and no session deletion", async () => {
    for (const handler of [GET, DELETE]) {
      const response = handler();
      expect(response.status).toBe(405);
      expect(response.headers.get("Allow")).toBe("POST");
    }
    expect(state.authenticate).not.toHaveBeenCalled();
  });

  it("does not exist while agent access is not deployed", () => {
    state.enabled = false;
    expect(GET().status).toBe(404);
    expect(DELETE().status).toBe(404);
  });

  it("never touches cookies or the cookie-session client", async () => {
    const { readFileSync } = await import("node:fs");
    for (const file of ["src/app/api/mcp/route.ts", "src/lib/mcp/auth.ts"]) {
      const source = readFileSync(file, "utf8").replace(/\/\/.*$/gm, "");
      expect(source).not.toMatch(/next\/headers|supabase\/server|cookies\(/);
    }
  });
});

describe("proxy matcher", () => {
  const pattern = new RegExp(`^${proxyConfig.matcher[0]}$`);

  it.each([
    "/api/mcp",
    "/api/mcp/",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
    "/_next/static/chunk.js",
    "/logo.png",
  ])("skips %s", (path) => {
    expect(pattern.test(path)).toBe(false);
  });

  it.each([
    "/",
    "/dashboard",
    "/admin/settings",
    "/oauth/consent/abcdefghijklmnop",
    "/api/mcp-other",
    "/api/cron/jobs",
    "/api/health/ready",
    "/well-known",
  ])("still runs on %s", (path) => {
    expect(pattern.test(path)).toBe(true);
  });
});
