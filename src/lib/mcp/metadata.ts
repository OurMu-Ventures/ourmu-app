import "server-only";

import { getPublicEnv } from "@/lib/env";

// Where the MCP endpoint lives and who issues its tokens. Every URL comes from
// configuration (NEXT_PUBLIC_APP_URL and the Supabase URL), never from request
// headers, so a forged Host header cannot point an agent at another server.

/** Path of the MCP endpoint. */
export const MCP_PATH = "/api/mcp";

/** Path prefix of the protected-resource document (RFC 9728). */
export const MCP_RESOURCE_METADATA_PATH =
  "/.well-known/oauth-protected-resource";

/**
 * Scopes an agent may ask for. Supabase Auth has no custom scopes and refuses
 * unknown ones; `email` is what it grants when a client asks for nothing.
 * `openid` is left out on purpose: it needs asymmetric signing keys.
 */
export const MCP_SCOPES_SUPPORTED = ["email"] as const;

function withoutTrailingSlash(url: string) {
  return url.replace(/\/+$/, "");
}

function appOrigin() {
  return new URL(getPublicEnv().NEXT_PUBLIC_APP_URL).origin;
}

/** The exact URL a person enters in their AI client. */
export function mcpResourceUrl(): string {
  return `${appOrigin()}${MCP_PATH}`;
}

/** The document a 401 points to. */
export function mcpResourceMetadataUrl(): string {
  return `${appOrigin()}${MCP_RESOURCE_METADATA_PATH}${MCP_PATH}`;
}

/** The Supabase Auth issuer: the `iss` of every token and the authorization server. */
export function mcpIssuer(): string {
  return `${withoutTrailingSlash(getPublicEnv().NEXT_PUBLIC_SUPABASE_URL)}/auth/v1`;
}

export type ProtectedResourceMetadata = {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  scopes_supported: string[];
  resource_name: string;
};

/** The protected-resource document, the same at both well-known paths. */
export function protectedResourceMetadata(): ProtectedResourceMetadata {
  return {
    resource: mcpResourceUrl(),
    authorization_servers: [mcpIssuer()],
    bearer_methods_supported: ["header"],
    scopes_supported: [...MCP_SCOPES_SUPPORTED],
    resource_name: "OURMU partner portal",
  };
}
