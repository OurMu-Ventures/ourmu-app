import { getMcpEnv } from "@/lib/env";
import { MCP_PATH, protectedResourceMetadata } from "@/lib/mcp/metadata";

// OAuth protected-resource metadata (RFC 9728): tells an AI client which
// authorization server signs people in for the MCP endpoint. Clients look for
// it at /.well-known/oauth-protected-resource/api/mcp first and at
// /.well-known/oauth-protected-resource second, so both are served, with the
// same document. Public by design; it holds no secrets.

export const dynamic = "force-dynamic";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

function notFound() {
  return Response.json(
    { error: "not_found" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );
}

/** True for the root document and for the one suffixed with the MCP path. */
function isKnownPath(path: string[] | undefined) {
  const suffix = path?.length ? `/${path.join("/")}` : "";
  return suffix === "" || suffix === MCP_PATH;
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path } = await params;
  if (!getMcpEnv().enabled || !isKnownPath(path)) return notFound();
  return Response.json(protectedResourceMetadata(), {
    headers: { "Cache-Control": "no-store", ...CORS },
  });
}

export async function OPTIONS(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> },
): Promise<Response> {
  const { path } = await params;
  if (!getMcpEnv().enabled || !isKnownPath(path)) return notFound();
  return new Response(null, { status: 204, headers: CORS });
}
