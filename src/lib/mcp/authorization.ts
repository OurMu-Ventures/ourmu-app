import "server-only";

import { z } from "zod";

import { getCurrentProfile } from "@/lib/auth";
import { requestId } from "@/lib/db";
import { getMcpEnv } from "@/lib/env";
import {
  decideConsent,
  decideViewer,
  type AuthorizationLookup,
  type ConsentDecision,
  type ConsentRequest,
} from "@/lib/mcp/consent";
import { mcpResourceUrl } from "@/lib/mcp/metadata";
import {
  McpStoreError,
  recordOAuthApproval,
  resolveGrant,
} from "@/lib/mcp/store";
import type { GrantResolution } from "@/lib/mcp/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

// Server side of the consent screen: reads the request and the viewer, and
// hands both to the pure rules in consent.ts.

const lookupSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("pending"),
    client_id: z.uuid(),
    client_name: z.string().nullable(),
    redirect_uri: z.string().min(1),
    resource: z.string().nullable(),
    scope: z.string(),
    state: z.string().nullable(),
    user_id: z.uuid().nullable(),
    consent_on_record: z.boolean(),
    expires_at: z.string().min(1),
  }),
  z.object({
    status: z.enum(["expired", "closed", "not_found", "unavailable"]),
  }),
]);

/**
 * Which app is asking, read by the service role straight from the Auth
 * tables. Unlike Supabase's own "authorization details" call this changes
 * nothing: that call issues the code by itself when Supabase remembers the
 * person's consent, which would skip the portal's checks. Never throws: a
 * failure is `unavailable`, and the screen refuses.
 */
export async function lookupAuthorization(
  authorizationId: string,
  userId: string,
): Promise<AuthorizationLookup> {
  try {
    const { data, error } = await createAdminClient().rpc(
      "mcp_authorization_client",
      { p_authorization_id: authorizationId, p_user_id: userId },
    );
    if (error) {
      console.error("mcp.consent.lookup_failed", { code: error.code ?? null });
      return { status: "unavailable" };
    }
    const parsed = lookupSchema.safeParse(data);
    if (!parsed.success) return { status: "unavailable" };
    const row = parsed.data;
    if (row.status !== "pending") return row;
    if (row.resource !== mcpResourceUrl()) return { status: "not_found" };
    return {
      status: "pending",
      clientId: row.client_id,
      clientName: row.client_name,
      redirectUri: row.redirect_uri,
      scope: row.scope,
      state: row.state,
      userId: row.user_id,
      consentOnRecord: row.consent_on_record,
      expiresAt: row.expires_at,
    };
  } catch {
    return { status: "unavailable" };
  }
}

export type ConsentViewerProfile = NonNullable<
  Awaited<ReturnType<typeof getCurrentProfile>>
>;

export type ConsentState = {
  decision: ConsentDecision;
  /** The signed-in profile; null only for `not_found` and `sign_in`. */
  profile: ConsentViewerProfile | null;
  /** The portal session's Supabase client (cookie session, never a bearer token). */
  supabase: Awaited<ReturnType<typeof createClient>> | null;
};

/**
 * Everything the consent screen and its actions decide on, in the order the
 * design fixes: deployment switch, portal session, account status,
 * administrators' two-factor, then the request and the portal's own grant.
 * Supabase Auth is not asked about the request here.
 */
export async function loadConsentState(
  authorizationId: string,
): Promise<ConsentState> {
  const env = getMcpEnv();
  if (!env.enabled) {
    return { decision: { kind: "not_found" }, profile: null, supabase: null };
  }
  const profile = await getCurrentProfile();
  const supabase = profile ? await createClient() : null;
  let aal2 = false;
  if (profile && supabase && profile.role === "admin") {
    const { data } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
    aal2 = data?.currentLevel === "aal2";
  }
  const base = { envEnabled: true, viewer: profile, aal2 };
  const early = decideViewer(base);
  if (early || !profile) {
    return { decision: early ?? { kind: "sign_in" }, profile, supabase };
  }

  const authorization = await lookupAuthorization(authorizationId, profile.id);
  let grant: GrantResolution | null = null;
  if (authorization.status === "pending") {
    try {
      grant = await resolveGrant({
        userId: profile.id,
        clientId: authorization.clientId,
        adminGrantMaxAgeDays: env.adminGrantMaxAgeDays,
      });
    } catch (error) {
      console.error("mcp.consent.grant_lookup_failed", {
        code: error instanceof McpStoreError ? error.code : null,
      });
    }
  }
  return {
    decision: decideConsent({
      ...base,
      authorization,
      grant,
      trustedHosts: env.trustedRedirectHosts,
    }),
    profile,
    supabase,
  };
}

/** Record the matching authorization before handing its code to the app. */
export function saveAuthorizationApproval(
  authorizationId: string,
  userId: string,
  request: ConsentRequest,
  explicit: boolean,
) {
  return recordOAuthApproval({
    authorizationId,
    userId,
    clientId: request.authorization.clientId,
    clientName: request.authorization.clientName,
    redirectHost: request.target.host,
    redirectUri: request.authorization.redirectUri,
    resource: mcpResourceUrl(),
    explicit,
    mfaVerified: explicit && request.isAdmin,
    adminGrantMaxAgeDays: getMcpEnv().adminGrantMaxAgeDays,
    requestId: requestId(),
  });
}
