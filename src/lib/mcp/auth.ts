import "server-only";

import { z } from "zod";

import { mcpContext } from "@/lib/commands/context";
import { toBytea } from "@/lib/db";
import { getMcpEnv } from "@/lib/env";
import { MCP_BEARER_MAX_LENGTH } from "@/lib/mcp/limits";
import {
  mcpIssuer,
  mcpResourceMetadataUrl,
  mcpResourceUrl,
} from "@/lib/mcp/metadata";
import { McpStoreError, resolveGrant } from "@/lib/mcp/store";
import type { McpCallInput, McpSession } from "@/lib/mcp/session";
import type { McpActor, ToolCtx, ToolRole } from "@/lib/mcp/types";
import { fingerprintRequestValue } from "@/lib/security/crypto";
import { createAdminClient } from "@/lib/supabase/admin";

// Who is calling /api/mcp. This module is the only place, besides the Server
// Actions, that may hand a command an identity (see commands/context.ts).
//
// The checks run cheapest first, so traffic without a real token costs no
// Supabase Auth call and no database read:
//   1. the Authorization header holds one bearer token of a sane shape;
//   2. signature and expiry (verified locally against the project's signing
//      keys), issuer and audience;
//   3. the token was issued to an OAuth client (`client_id`) for a session
//      (`session_id`): a browser session's token is refused;
//   4. Supabase Auth still knows the session (revocation);
//   5. the profile is active, the portal's own grant for this user and client
//      is live, and the token's session began after that approval (so a token
//      from before a revocation stays refused when the app is approved
//      again), in one database read.
// The route never reads cookies, and the caller's token is never used against
// Supabase data: after these checks everything runs with the service role.

const MAX_USER_AGENT_LENGTH = 500;

const BEARER = /^Bearer[ \t]+(\S+)[ \t]*$/i;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

const claimsSchema = z.object({
  iss: z.string(),
  aud: z.union([z.string(), z.array(z.string())]),
  sub: z.uuid(),
  exp: z.number(),
  role: z.literal("authenticated"),
  client_id: z.uuid(),
  session_id: z.uuid(),
});

export type McpAuthFailure =
  | "disabled"
  | "missing_token"
  | "invalid_token"
  | "grant_missing"
  | "account_inactive"
  | "agent_access_off"
  | "unavailable";

export type McpAuthResult =
  | { ok: true; session: McpSession }
  | { ok: false; reason: McpAuthFailure; response: Response };

function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
}

function quoted(value: string) {
  return `"${value.replace(/[^\x20-\x7e]/g, "").replace(/["\\]/g, "")}"`;
}

/**
 * 401 with the pointer an MCP client follows to start (or restart) sign-in.
 * Without a description there was no token at all, which is not an error
 * (RFC 6750 section 3).
 */
function unauthorized(
  reason: Extract<
    McpAuthFailure,
    "missing_token" | "invalid_token" | "grant_missing"
  >,
  description?: string,
): McpAuthResult {
  const challenge = [
    ...(description
      ? [`error="invalid_token"`, `error_description=${quoted(description)}`]
      : []),
    `resource_metadata=${quoted(mcpResourceMetadataUrl())}`,
  ].join(", ");
  return {
    ok: false,
    reason,
    response: json(
      401,
      description
        ? { error: "invalid_token", error_description: description }
        : {
            error: "unauthorized",
            error_description: "Sign in to use this server.",
          },
      { "WWW-Authenticate": `Bearer ${challenge}` },
    ),
  };
}

/** 403: the token is real, but signing in again would not help. */
function forbidden(
  reason: Extract<McpAuthFailure, "account_inactive" | "agent_access_off">,
  description: string,
): McpAuthResult {
  return {
    ok: false,
    reason,
    response: json(403, {
      error: "access_denied",
      error_description: description,
    }),
  };
}

function unavailable(): McpAuthResult {
  return {
    ok: false,
    reason: "unavailable",
    response: json(
      503,
      {
        error: "temporarily_unavailable",
        error_description: "Sign-in could not be checked. Try again shortly.",
      },
      { "Retry-After": "5" },
    ),
  };
}

const INVALID = "The access token is missing, malformed, expired or revoked.";

/** The bearer token, or null when the header is absent, or "" when it is unusable. */
function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (header === null) return null;
  const match = BEARER.exec(header);
  if (!match) return "";
  const token = match[1];
  if (token.length > MCP_BEARER_MAX_LENGTH || !JWT_SHAPE.test(token)) return "";
  return token;
}

function cleanText(value: string, max: number) {
  return value
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * Agreement-acceptance evidence for an agent call: who the agent says it is,
 * and a fingerprint of where the request came from, built with the same
 * helper and the same "unknown" fallback as the web forms.
 */
function evidenceFrom(request: Request, clientName: string) {
  const agent =
    cleanText(request.headers.get("user-agent") ?? "", MAX_USER_AGENT_LENGTH) ||
    "unknown";
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0] ?? "unknown";
  return {
    userAgent: cleanText(`mcp/${clientName} ${agent}`, MAX_USER_AGENT_LENGTH),
    ipFingerprint: toBytea(fingerprintRequestValue("ip", ip)),
  };
}

/**
 * Verify the caller of /api/mcp. Never throws: every refusal is a ready HTTP
 * response (404 when agent access is not deployed, 401 to sign in again, 403
 * when signing in again cannot help, 503 when the check itself failed).
 */
export async function authenticateMcpRequest(
  request: Request,
  signal?: AbortSignal,
): Promise<McpAuthResult> {
  const env = getMcpEnv();
  if (!env.enabled) {
    return {
      ok: false,
      reason: "disabled",
      response: json(404, { error: "not_found" }),
    };
  }

  // 1. Shape and length, before anything that costs a network call.
  const token = bearerToken(request);
  if (token === null) return unauthorized("missing_token");
  if (token === "") return unauthorized("invalid_token", INVALID);

  // 2. Signature and expiry, then issuer and audience.
  let auth: ReturnType<typeof createAdminClient>["auth"];
  let rawClaims: unknown;
  try {
    auth = (signal ? createAdminClient(signal) : createAdminClient()).auth;
    const { data, error } = await auth.getClaims(token);
    if (error || !data?.claims) return unauthorized("invalid_token", INVALID);
    rawClaims = data.claims;
  } catch {
    return unavailable();
  }
  // 3. Only tokens issued to an OAuth client for a session.
  const claims = claimsSchema.safeParse(rawClaims);
  if (
    !claims.success ||
    claims.data.iss !== mcpIssuer() ||
    ![claims.data.aud].flat().includes("authenticated") ||
    claims.data.exp * 1000 <= Date.now()
  ) {
    return unauthorized("invalid_token", INVALID);
  }
  const {
    sub: userId,
    client_id: clientId,
    session_id: sessionId,
  } = claims.data;

  // 4. The session still exists at Supabase Auth (a revoked grant fails here).
  try {
    const { data, error } = await auth.getUser(token);
    if (error || !data?.user || data.user.id !== userId) {
      return unauthorized("invalid_token", INVALID);
    }
  } catch {
    return unavailable();
  }

  // 5. Active profile, live grant, a session of the current approval, and
  //    the database kill switch.
  let resolution: Awaited<ReturnType<typeof resolveGrant>>;
  try {
    resolution = await resolveGrant(
      {
        userId,
        clientId,
        adminGrantMaxAgeDays: env.adminGrantMaxAgeDays,
        sessionId,
        resource: mcpResourceUrl(),
      },
      signal,
    );
  } catch (error) {
    console.error("mcp.auth.grant_lookup_failed", {
      code: error instanceof McpStoreError ? error.code : null,
    });
    return unavailable();
  }
  const { status, profile, grant } = resolution;
  if (status === "disabled") {
    return forbidden("agent_access_off", "Agent access is switched off.");
  }
  if (status === "no_profile" || status === "inactive") {
    return forbidden(
      "account_inactive",
      "This account does not currently have portal access.",
    );
  }
  if (
    status !== "ok" ||
    !profile ||
    !grant ||
    grant.revokedAt ||
    profile.id !== userId ||
    profile.access_status !== "active"
  ) {
    // Signing in again leads to the consent page, where the person approves
    // (or, with a live grant, straight to a new session).
    return unauthorized(
      "grant_missing",
      "This app is not approved for this account, or its access was revoked. Connect it again and approve it.",
    );
  }

  return {
    ok: true,
    session: sessionFor(
      {
        userId,
        role: profile.role,
        profile,
        clientId,
        clientName: grant.clientName,
        grantId: grant.id,
        sessionId,
        // Agent tokens are always single-factor. For an administrator, two-factor
        // means: approved this app with an authenticator code recently enough.
        mfa: profile.role === "admin" && grant.mfaFresh,
        ...evidenceFrom(request, grant.clientName),
      },
      signal ?? request.signal,
    ),
  };
}

/** Why `contextFor` refused. The message is safe to show to the agent. */
export class McpContextError extends Error {
  readonly code: "mfa_stale" | "forbidden";
  constructor(code: "mfa_stale" | "forbidden", message: string) {
    super(message);
    this.name = "McpContextError";
    this.code = code;
  }
}

/**
 * The hand-over to the tool wrapper for a verified caller.
 *
 * `contextFor("partner")` gives a partner context to anyone (an administrator
 * is a partner too). `contextFor("admin")` needs an administrator whose
 * approval of this app was made with two-factor recently enough, which is what
 * `requireAdmin()` demands of a browser session; otherwise it throws
 * McpContextError (`mfa_stale` or `forbidden`) and nothing runs.
 *
 * The request's abort signal is kept on the session for the wrapper's own
 * reads, but a context carries a signal only when the wrapper passes one for
 * that call. It does so for reads; a command that changes data gets none, so
 * a dropped connection cannot stop it between two of its writes (a Server
 * Action runs to completion in the same way).
 *
 * This function takes the actor on faith. Only `authenticateMcpRequest`
 * above may call it in `src/`; tests/unit/command-context.test.ts fails if
 * another module does.
 */
export function sessionFor(actor: McpActor, signal?: AbortSignal): McpSession {
  const frozenActor = Object.freeze({ ...actor });
  return Object.freeze({
    actor: frozenActor,
    ...(signal ? { signal } : {}),
    contextFor<R extends ToolRole>(role: R, call: McpCallInput): ToolCtx<R> {
      const callSignal = call.signal;
      const input = {
        profile: frozenActor.profile,
        clientId: frozenActor.clientId,
        createAdminClient,
        mfa: frozenActor.mfa,
        confirmationConsumed: call.confirmationConsumed,
        evidence: {
          userAgent: frozenActor.userAgent,
          ipFingerprint: frozenActor.ipFingerprint,
        },
        newRequestId: call.newRequestId,
        ...(callSignal ? { signal: callSignal } : {}),
      };
      if (role !== "admin") return mcpContext.investor(input) as ToolCtx<R>;
      if (
        frozenActor.role !== "admin" ||
        frozenActor.profile.role !== "admin"
      ) {
        throw new McpContextError(
          "forbidden",
          "This tool is for administrators.",
        );
      }
      if (!frozenActor.mfa) {
        throw new McpContextError(
          "mfa_stale",
          `Administrator tools need this app to have been approved with your authenticator code in the last ${getMcpEnv().adminGrantMaxAgeDays} days. Connect the app again and approve it, then retry.`,
        );
      }
      return mcpContext.admin(input) as ToolCtx<R>;
    },
  });
}
