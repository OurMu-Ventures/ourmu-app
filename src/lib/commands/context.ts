import type { Tables } from "@/lib/database.types";
import type { createAdminClient } from "@/lib/supabase/admin";

// The context every command and query receives. Authorization happens at the
// boundary: a Server Action calls requireInvestor / requireAdmin and then
// builds a context with `webContext`; the MCP auth module performs the
// equivalent checks and builds one with `mcpContext`. Commands accept only the
// branded types below, so nothing else can hand them an identity.
//
// This module has no server imports on purpose. Server Actions pass in the
// functions they already import (WebContextSource), so each action keeps
// exactly the imports, and the tests exactly the mocks, it has today.

/** The profile columns the portal session loads (same as getCurrentProfile). */
export type CommandProfile = Pick<
  Tables<"profiles">,
  | "id"
  | "role"
  | "access_status"
  | "legal_name"
  | "email"
  | "phone"
  | "date_of_birth"
  | "address"
  | "district"
  | "country"
  | "kyc_status"
  | "is_test"
  | "investment_limit_ugx"
  | "onboarding_completed_at"
>;

/** The service-role Supabase client. */
export type CommandDb = ReturnType<typeof createAdminClient>;

export type CommandChannel = "web" | "mcp";

/** Agreement-acceptance evidence. Never null: the fallback is "unknown". */
export type CommandEvidence = {
  userAgent: string;
  /** Bytea text (`\x…`), ready for an RPC's p_ip_fingerprint. */
  ipFingerprint: string;
};

type ContextMembers = {
  readonly userId: string;
  readonly profile: CommandProfile;
  readonly channel: CommandChannel;
  /** The OAuth client acting for the user; null on the web. */
  readonly clientId: string | null;
  /**
   * The service-role client. Each read makes a new client, exactly like a
   * `createAdminClient()` call in an action, so keep it in a local.
   */
  readonly db: CommandDb;
  /**
   * Two-factor state to pass as p_admin_aal2. Web: the session is AAL2 now.
   * MCP: the grant was approved with two-factor recently enough.
   */
  mfa(): Promise<boolean>;
  /**
   * The check email-contact actions make before changing anything. Web: the
   * session was issued within ten minutes (and is AAL2 for an administrator;
   * pass the role the action passes today, default the profile's). MCP: the
   * per-action code for this call was consumed.
   */
  sessionFresh(role?: "investor" | "admin"): Promise<boolean>;
  evidence(): Promise<CommandEvidence>;
  /**
   * A request id for audit() and p_request_id. Web: one `requestId()` call.
   * MCP: the tool call's id first, then linked ids.
   */
  newRequestId(): string;
  readonly signal?: AbortSignal;
};

const investorBrand: unique symbol = Symbol("ourmu.InvestorCtx");
const adminBrand: unique symbol = Symbol("ourmu.AdminCtx");
const issued = new WeakSet<object>();

/** An authenticated, active portal user. Administrators are investors too. */
export type InvestorCtx = ContextMembers & { readonly [investorBrand]: true };
/** An authenticated, active administrator. */
export type AdminCtx = InvestorCtx & { readonly [adminBrand]: true };

/** True only for a context built by `webContext` or `mcpContext`. */
export function isInvestorCtx(value: unknown): value is InvestorCtx {
  return typeof value === "object" && value !== null && issued.has(value);
}

/** True only for an administrator context built by `webContext` or `mcpContext`. */
export function isAdminCtx(value: unknown): value is AdminCtx {
  return (
    isInvestorCtx(value) &&
    (value as { [adminBrand]?: unknown })[adminBrand] === true
  );
}

type Lazy = Pick<
  ContextMembers,
  "mfa" | "sessionFresh" | "evidence" | "newRequestId"
> & { db: () => CommandDb };

function build(
  admin: boolean,
  fixed: Pick<ContextMembers, "profile" | "channel" | "clientId" | "signal">,
  lazy: Lazy,
) {
  const context = Object.defineProperties(
    {
      userId: fixed.profile.id,
      profile: fixed.profile,
      channel: fixed.channel,
      clientId: fixed.clientId,
      mfa: lazy.mfa,
      sessionFresh: lazy.sessionFresh,
      evidence: lazy.evidence,
      newRequestId: lazy.newRequestId,
      ...(fixed.signal ? { signal: fixed.signal } : {}),
    },
    {
      db: { get: lazy.db, enumerable: true },
      [investorBrand]: { value: true },
      ...(admin ? { [adminBrand]: { value: true } } : {}),
    },
  );
  issued.add(context);
  return Object.freeze(context) as unknown;
}

// ---------------------------------------------------------------------------
// Web
// ---------------------------------------------------------------------------

type SessionClient = {
  auth: {
    getClaims(): Promise<{
      data: { claims?: { iat?: unknown } | null } | null;
    }>;
    mfa: {
      getAuthenticatorAssuranceLevel(): Promise<{
        data: { currentLevel?: unknown } | null;
      }>;
    };
  };
};

/**
 * The server functions a Server Action already imports, handed to the context
 * so each lazy member runs them at the point the command asks. Pass only what
 * the action imports today; a member whose function is missing throws.
 */
export type WebContextSource = {
  /** `createAdminClient` from "@/lib/supabase/admin" (for `db`). */
  createAdminClient?: (signal?: AbortSignal) => CommandDb;
  /** `createClient` from "@/lib/supabase/server" (for `mfa` and `sessionFresh`). */
  createClient?: () => Promise<SessionClient>;
  /** `requestId` from "@/lib/db" (for `newRequestId`). */
  requestId?: () => string;
  /** `headers` from "next/headers" (for `evidence`). */
  headers?: () => Promise<{ get(name: string): string | null }>;
  /** `toBytea` from "@/lib/db" (for `evidence`). */
  toBytea?: (value: Buffer) => string;
  /** `fingerprintRequestValue` from "@/lib/security/crypto" (for `evidence`). */
  fingerprintRequestValue?: (context: "ip", value: string) => Buffer;
  signal?: AbortSignal;
};

const FRESH_SESSION_SECONDS = 600;

function need<K extends keyof WebContextSource>(
  source: WebContextSource,
  key: K,
): NonNullable<WebContextSource[K]> {
  const value = source[key];
  if (value == null) {
    throw new Error(`The web context was built without ${key}.`);
  }
  return value;
}

function webLazy(profile: CommandProfile, source: WebContextSource): Lazy {
  const sessionIsAal2 = async (client: SessionClient) => {
    const { data: aal } = await client.auth.mfa.getAuthenticatorAssuranceLevel();
    return aal?.currentLevel === "aal2";
  };
  return {
    db: () => {
      const create = need(source, "createAdminClient");
      return source.signal ? create(source.signal) : create();
    },
    mfa: async () => sessionIsAal2(await need(source, "createClient")()),
    sessionFresh: async (role = profile.role) => {
      const client = await need(source, "createClient")();
      const { data } = await client.auth.getClaims();
      const issuedAt = Number(data?.claims?.iat ?? 0);
      if (!issuedAt || Date.now() / 1000 - issuedAt > FRESH_SESSION_SECONDS) {
        return false;
      }
      return role === "admin" ? sessionIsAal2(client) : true;
    },
    evidence: async () => {
      const requestHeaders = await need(source, "headers")();
      const ip =
        requestHeaders.get("x-forwarded-for")?.split(",")[0] ?? "unknown";
      return {
        userAgent: requestHeaders.get("user-agent") ?? "unknown",
        ipFingerprint: need(
          source,
          "toBytea",
        )(need(source, "fingerprintRequestValue")("ip", ip)),
      };
    },
    newRequestId: () => need(source, "requestId")(),
  };
}

function web(admin: boolean, profile: CommandProfile, source: WebContextSource) {
  return build(
    admin,
    { profile, channel: "web", clientId: null, signal: source.signal },
    webLazy(profile, source),
  );
}

/**
 * Entry point for Server Actions, pages and route handlers. Call it only
 * after `requireInvestor()` / `requireAdmin()` returned the profile: the
 * context is the proof that the check happened, and it is not repeated here.
 */
export const webContext = {
  investor(profile: CommandProfile, source: WebContextSource = {}): InvestorCtx {
    return web(false, profile, source) as InvestorCtx;
  },
  admin(profile: CommandProfile, source: WebContextSource = {}): AdminCtx {
    return web(true, profile, source) as AdminCtx;
  },
};

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

/** Everything about one tool call, already verified by the MCP auth module. */
export type McpContextInput = {
  /** The profile row loaded by service role for the token's user. */
  profile: CommandProfile;
  /** The OAuth client id from the verified token, with a live grant. */
  clientId: string;
  /** `createAdminClient` from "@/lib/supabase/admin". */
  createAdminClient: (signal?: AbortSignal) => CommandDb;
  /** The grant was approved with two-factor within the allowed age. */
  mfa: boolean;
  /** The per-action code for this call was consumed. */
  confirmationConsumed: boolean;
  evidence: CommandEvidence;
  /** Usually `requestIdSequence(callRequestId).next`. */
  newRequestId: () => string;
  signal?: AbortSignal;
};

function mcp(admin: boolean, input: McpContextInput) {
  const { profile } = input;
  if (!profile?.id || profile.access_status !== "active") {
    throw new Error("An agent context needs an active account.");
  }
  if (admin && profile.role !== "admin") {
    throw new Error("An administrator agent context needs an administrator.");
  }
  if (!input.clientId) {
    throw new Error("An agent context needs its OAuth client.");
  }
  const evidence: CommandEvidence = {
    userAgent: input.evidence.userAgent || "unknown",
    ipFingerprint: input.evidence.ipFingerprint,
  };
  const mfa = input.mfa === true;
  const fresh = input.confirmationConsumed === true;
  return build(
    admin,
    {
      profile,
      channel: "mcp",
      clientId: input.clientId,
      signal: input.signal,
    },
    {
      db: () =>
        input.signal
          ? input.createAdminClient(input.signal)
          : input.createAdminClient(),
      mfa: async () => mfa,
      sessionFresh: async () => fresh,
      evidence: async () => ({ ...evidence }),
      newRequestId: input.newRequestId,
    },
  );
}

/**
 * Entry point for src/lib/mcp/auth.ts only, after it verified the bearer
 * token, the active profile, the role and the live grant.
 */
export const mcpContext = {
  investor(input: McpContextInput): InvestorCtx {
    return mcp(false, input) as InvestorCtx;
  },
  admin(input: McpContextInput): AdminCtx {
    return mcp(true, input) as AdminCtx;
  },
};

/**
 * Request ids for one MCP tool call. The first id handed out is the call's
 * own (the one in the agent trail); a command that asks for more gets fresh
 * ids, which the tool wrapper stores as the call's linked request ids.
 */
export function requestIdSequence(
  callRequestId: string,
  generate: () => string = () => crypto.randomUUID(),
) {
  let first = true;
  const linked: string[] = [];
  return {
    next(): string {
      if (first) {
        first = false;
        return callRequestId;
      }
      const id = generate();
      linked.push(id);
      return id;
    },
    /** Ids handed out after the first, oldest first. */
    linked(): string[] {
      return [...linked];
    },
  };
}
