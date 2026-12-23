import type { GrantResolution } from "@/lib/mcp/types";

// The rules of the consent screen (/oauth/consent/<authorization id>), where a
// signed-in person lets an AI app act for them. Pure: no server imports, so
// the page, its actions and the unit tests share exactly these decisions.

/**
 * A Supabase authorization id. It travels in the path, so only characters
 * that cannot change the path are accepted (today's ids are 32 base32
 * characters).
 */
const AUTHORIZATION_ID = /^[A-Za-z0-9_-]{16,128}$/;

/** The id, or null when it is not one. */
export function parseAuthorizationId(raw: unknown): string | null {
  return typeof raw === "string" && AUTHORIZATION_ID.test(raw) ? raw : null;
}

/**
 * The consent screen for an authorization. A path with no query string, so it
 * survives the sign-in and two-factor round trips (see lib/redirect.ts).
 */
export function consentPath(authorizationId: string): string {
  return `/oauth/consent/${authorizationId}`;
}

/** One pending authorization request, as the service role reads it. */
export type PendingAuthorization = {
  status: "pending";
  clientId: string;
  /** Chosen by the app when it registered. Untrusted. */
  clientName: string | null;
  redirectUri: string;
  scope: string;
  state: string | null;
  /** The account the request is already tied to, if any. */
  userId: string | null;
  /**
   * Supabase Auth remembers this person's consent for this app, so asking it
   * for the request's details would issue the code at once.
   */
  consentOnRecord: boolean;
  expiresAt: string;
};

export type AuthorizationLookup =
  | PendingAuthorization
  | { status: "expired" | "closed" | "not_found" | "unavailable" };

/** Where the person will be sent after approving, and whether we know it. */
export type RedirectTarget = {
  /** Host name to record with the grant; null when the address has none. */
  host: string | null;
  /** What to show first on the screen: the host, or the whole address. */
  label: string;
  /** On the list of recognised hosts, over https (or http on this machine). */
  trusted: boolean;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Reads the app's redirect address. The app's name is whatever it chose to
 * call itself, so the screen leads with this instead.
 */
export function redirectTarget(
  redirectUri: string,
  trustedHosts: readonly string[],
): RedirectTarget {
  let url: URL;
  try {
    url = new URL(redirectUri);
  } catch {
    return { host: null, label: redirectUri, trusted: false };
  }
  const host = url.hostname.toLowerCase();
  if (!host) return { host: null, label: redirectUri, trusted: false };
  const web =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOCAL_HOSTS.has(host));
  const listed = trustedHosts.some(
    (trusted) => trusted.toLowerCase() === host.replace(/^\[|\]$/g, ""),
  );
  return {
    host,
    // A custom scheme (a desktop app) is shown whole: its "host" proves nothing.
    label: web ? host : `${url.protocol}//${url.host}`,
    trusted: web && listed && !url.username && !url.password,
  };
}

export type ConsentViewer = {
  id: string;
  role: "investor" | "admin";
  access_status: string;
};

export type ConsentInput = {
  /** MCP_ENABLED. */
  envEnabled: boolean;
  /** The signed-in portal profile, or null. */
  viewer: ConsentViewer | null;
  /** The portal session passed two-factor (AAL2). */
  aal2: boolean;
  /** Null until the viewer is known to be allowed to ask. */
  authorization: AuthorizationLookup | null;
  /** The portal's own grant for (viewer, client); carries the database switch. */
  grant: GrantResolution | null;
  trustedHosts: readonly string[];
};

export type ConsentRequest = {
  authorization: PendingAuthorization;
  target: RedirectTarget;
  isAdmin: boolean;
};

/**
 * What the consent screen does, decided before Supabase Auth is asked
 * anything about the request:
 *
 * - `not_found`: agent access is not deployed.
 * - `sign_in` / `no_access` / `two_factor`: send the person to sign in, to the
 *   disabled-account notice, or (administrators) to verify two-factor, and
 *   back.
 * - `switched_off`: the administrators' switch is off.
 * - `expired` / `unavailable` / `other_account`: nothing to approve here.
 * - `blocked`: an administrator may not approve an app from an unlisted host.
 * - `continue`: the portal's grant is live (and, for an administrator, its
 *   two-factor approval is recent enough) and the code would go to the same
 *   recognised address the person approved: let Supabase continue silently.
 * - `ask`: show Approve and Deny.
 */
export type ConsentDecision =
  | { kind: "not_found" }
  | { kind: "sign_in" }
  | { kind: "no_access" }
  | { kind: "two_factor" }
  | { kind: "switched_off" }
  | { kind: "expired" }
  | { kind: "unavailable" }
  | { kind: "other_account" }
  | ({ kind: "blocked" } & ConsentRequest)
  | ({ kind: "continue" } & ConsentRequest)
  | ({ kind: "ask"; unrecognised: boolean } & ConsentRequest);

/** The checks that need no knowledge of the request, in order. */
export function decideViewer(
  input: Pick<ConsentInput, "envEnabled" | "viewer" | "aal2">,
): Extract<
  ConsentDecision,
  { kind: "not_found" | "sign_in" | "no_access" | "two_factor" }
> | null {
  if (!input.envEnabled) return { kind: "not_found" };
  if (!input.viewer) return { kind: "sign_in" };
  if (input.viewer.access_status !== "active") return { kind: "no_access" };
  if (input.viewer.role === "admin" && !input.aal2)
    return { kind: "two_factor" };
  return null;
}

export function decideConsent(input: ConsentInput): ConsentDecision {
  const early = decideViewer(input);
  if (early) return early;
  const viewer = input.viewer as ConsentViewer;
  const { authorization, grant } = input;
  if (!authorization || authorization.status === "unavailable") {
    return { kind: "unavailable" };
  }
  if (authorization.status !== "pending") return { kind: "expired" };
  if (authorization.userId && authorization.userId !== viewer.id) {
    return { kind: "other_account" };
  }
  if (!grant) return { kind: "unavailable" };
  if (!grant.enabled || grant.status === "disabled") {
    return { kind: "switched_off" };
  }
  if (grant.status === "no_profile" || grant.status === "inactive") {
    return { kind: "no_access" };
  }
  const isAdmin = viewer.role === "admin";
  const request: ConsentRequest = {
    authorization,
    target: redirectTarget(authorization.redirectUri, input.trustedHosts),
    isAdmin,
  };
  if (isAdmin && !request.target.trusted)
    return { kind: "blocked", ...request };
  const live =
    grant.status === "ok" &&
    grant.grant !== null &&
    grant.grant.revokedAt === null &&
    grant.grant.clientId === authorization.clientId;
  // An app may register several redirect addresses, and Supabase Auth remembers
  // consent per app, not per address. Without a screen the code may only go
  // where the person already agreed to send it: the host recorded with the
  // grant, and only while that host is a recognised one. Any other address is
  // shown again, with the warning when it is not recognised.
  const sameAddress =
    request.target.trusted &&
    request.target.host !== null &&
    grant.grant?.redirectHost === request.target.host;
  if (live && sameAddress && (!isAdmin || grant.grant?.mfaFresh === true)) {
    return { kind: "continue", ...request };
  }
  return { kind: "ask", unrecognised: !request.target.trusted, ...request };
}

/**
 * The address that tells the app the person said no, built from the request
 * itself (RFC 6749 section 4.1.2.1). Used when Supabase Auth cannot be asked
 * to deny without first approving on its own.
 */
export function denialRedirect(
  authorization: Pick<PendingAuthorization, "redirectUri" | "state">,
): string | null {
  let url: URL;
  try {
    url = new URL(authorization.redirectUri);
  } catch {
    return null;
  }
  url.searchParams.set("error", "access_denied");
  url.searchParams.set(
    "error_description",
    "The account holder did not approve the connection.",
  );
  if (authorization.state) url.searchParams.set("state", authorization.state);
  return url.toString();
}
