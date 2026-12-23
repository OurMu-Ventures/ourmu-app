import {
  createMcpHandler,
  isLegacyRequest,
} from "@modelcontextprotocol/server";

import { getMcpEnv } from "@/lib/env";
import { authenticateMcpRequest } from "@/lib/mcp/auth";
import { buildServerFor } from "@/lib/mcp/server";
import type { McpSession } from "@/lib/mcp/session";

// The remote MCP endpoint for AI agents acting for a signed-in partner or
// administrator. Bearer token only: this route never reads cookies, so a
// browser that happens to hold a portal session cannot be made to call it.
//
// Stateless: every request is verified (src/lib/mcp/auth.ts) and answered by a
// fresh server holding only that caller's tools.

export const dynamic = "force-dynamic";
// Keep in step with MCP_ROUTE_MAX_DURATION_SECONDS (Next.js needs a literal).
export const maxDuration = 60;

/** The largest request body read, as in the SDK's own default (4 MiB). */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

const mcp = createMcpHandler(
  ({ authInfo }) => {
    const session = (authInfo?.extra as { session?: McpSession } | undefined)
      ?.session;
    // Unreachable: POST below always passes the verified session.
    if (!session) throw new Error("The MCP server was built without a caller.");
    return buildServerFor(session);
  },
  {
    // No long-lived change streams: the tool list only changes on deploy, and
    // an open stream would hold a serverless function until it times out.
    maxSubscriptions: 0,
    maxRequestBodySize: MAX_BODY_BYTES,
    onerror: (error) => {
      console.error("mcp.transport_error", { name: error.name });
    },
  },
);

function rpcError(status: number, code: number, message: string, headers = {}) {
  return Response.json(
    { jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { "Cache-Control": "no-store", ...headers } },
  );
}

function notFound() {
  return Response.json(
    { error: "not_found" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );
}

/** The request body as text, or null when it is larger than the limit. */
async function readBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** How many tool calls a JSON-RPC batch carries (0 for anything else). */
function batchedToolCalls(body: string): number {
  if (!body.trimStart().startsWith("[")) return 0;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return 0;
  }
  if (!Array.isArray(parsed)) return 0;
  return parsed.filter(
    (message) =>
      typeof message === "object" &&
      message !== null &&
      (message as { method?: unknown }).method === "tools/call",
  ).length;
}

export async function POST(request: Request): Promise<Response> {
  // Verified before the body is read, so the 401 is an HTTP status an MCP
  // client can act on and unauthenticated traffic costs nothing more.
  const auth = await authenticateMcpRequest(request);
  if (!auth.ok) return auth.response;

  const body = await readBody(request);
  if (body === null) {
    return rpcError(413, -32600, "The request is too large.");
  }
  // Older clients may batch. Each tool call is rate-limited, logged and (for
  // some) confirmed on its own, so a batch may carry at most one.
  if (batchedToolCalls(body) > 1) {
    return rpcError(400, -32600, "Send one tools/call per request.");
  }

  const forwarded = new Request(request.url, {
    method: "POST",
    headers: request.headers,
    body,
    signal: request.signal,
  });
  const legacy = await isLegacyRequest(forwarded, undefined, {
    maxRequestBodySize: MAX_BODY_BYTES,
  });
  const response = await mcp.fetch(forwarded, {
    authInfo: {
      // The bearer token stops here: tools work with the service role.
      token: "",
      clientId: auth.session.actor.clientId,
      scopes: [],
      extra: { session: auth.session },
    },
  });

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  // 2025-era requests are answered as an event stream that resolves before
  // the tool has finished. Wait for it, so the tool's work (and any cache
  // revalidation it asked for) is complete when this function returns.
  // Requests of the current protocol already resolve with finished JSON.
  if (
    legacy &&
    response.headers.get("content-type")?.includes("text/event-stream")
  ) {
    return new Response(await response.text(), {
      status: response.status,
      headers,
    });
  }
  return new Response(response.body, { status: response.status, headers });
}

// Session streams and session deletion belong to the 2025-era stateful
// transport, which this endpoint does not offer.
function methodNotAllowed(): Response {
  if (!getMcpEnv().enabled) return notFound();
  return rpcError(405, -32000, "Method not allowed.", { Allow: "POST" });
}

export { methodNotAllowed as GET, methodNotAllowed as DELETE };
