import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  calls: [] as string[],
  env: {
    enabled: true,
    adminGrantMaxAgeDays: 30,
    trustedRedirectHosts: [] as string[],
  },
  getClaims: vi.fn(),
  getUser: vi.fn(),
  resolveGrant: vi.fn(),
  createAdminClient: vi.fn(),
  fingerprint: vi.fn(),
}));
vi.mock("@/lib/env", () => ({
  getMcpEnv: () => state.env,
  getPublicEnv: () => ({
    NEXT_PUBLIC_APP_URL: "https://partners.example.test",
    NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.test",
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: (...args: unknown[]) => state.createAdminClient(...args),
}));
vi.mock("@/lib/mcp/store", () => ({
  McpStoreError: class McpStoreError extends Error {
    code: string | null = null;
  },
  resolveGrant: (...args: unknown[]) => state.resolveGrant(...args),
}));
vi.mock("@/lib/db", () => ({
  toBytea: (value: Buffer) => `\\x${value.toString("hex")}`,
}));
vi.mock("@/lib/security/crypto", () => ({
  fingerprintRequestValue: (...args: unknown[]) => state.fingerprint(...args),
}));

import {
  isAdminCtx,
  isInvestorCtx,
  requestIdSequence,
} from "@/lib/commands/context";
import {
  McpContextError,
  authenticateMcpRequest,
  sessionFor,
} from "@/lib/mcp/auth";
import { MCP_BEARER_MAX_LENGTH } from "@/lib/mcp/limits";
import type { GrantResolution, McpActor } from "@/lib/mcp/types";

const USER = "b0000000-0000-4000-8000-000000000001";
const ADMIN = "a0000000-0000-4000-8000-000000000001";
const CLIENT = "c1000000-0000-4000-8000-000000000001";
const SESSION = "d1000000-0000-4000-8000-000000000001";
const REQUEST = "e1000000-0000-4000-8000-000000000001";
const TOKEN = "aGVhZGVy.cGF5bG9hZA.c2lnbmF0dXJl";
const ISSUER = "https://project.supabase.test/auth/v1";
const METADATA =
  "https://partners.example.test/.well-known/oauth-protected-resource/api/mcp";

function claims(overrides: Record<string, unknown> = {}) {
  return {
    iss: ISSUER,
    aud: "authenticated",
    sub: USER,
    exp: Math.floor(Date.now() / 1000) + 3600,
    role: "authenticated",
    aal: "aal1",
    client_id: CLIENT,
    session_id: SESSION,
    ...overrides,
  };
}

function profile(overrides: Record<string, unknown> = {}) {
  return {
    id: USER,
    role: "investor",
    access_status: "active",
    legal_name: "Test Partner",
    email: "partner@example.test",
    ...overrides,
  } as GrantResolution["profile"];
}

function grant(overrides: Record<string, unknown> = {}) {
  return {
    id: "f1000000-0000-4000-8000-000000000001",
    clientId: CLIENT,
    clientName: "Example App",
    redirectHost: "claude.ai",
    approvedAt: "2026-12-20T10:00:00+00:00",
    mfaVerifiedAt: null,
    revokedAt: null,
    lastUsedAt: null,
    mfaFresh: false,
    ...overrides,
  } as NonNullable<GrantResolution["grant"]>;
}

function resolution(overrides: Partial<GrantResolution> = {}): GrantResolution {
  return {
    status: "ok",
    enabled: true,
    profile: profile(),
    grant: grant(),
    ...overrides,
  };
}

function request(
  headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` },
) {
  return new Request("https://attacker.example/api/mcp", {
    method: "POST",
    headers,
  });
}

async function refusal(
  result: Awaited<ReturnType<typeof authenticateMcpRequest>>,
) {
  if (result.ok) throw new Error("expected a refusal");
  return {
    reason: result.reason,
    status: result.response.status,
    challenge: result.response.headers.get("WWW-Authenticate"),
    cache: result.response.headers.get("Cache-Control"),
    body: (await result.response.json()) as Record<string, unknown>,
  };
}

beforeEach(() => {
  state.calls = [];
  state.env = {
    enabled: true,
    adminGrantMaxAgeDays: 30,
    trustedRedirectHosts: [],
  };
  state.getClaims.mockReset().mockImplementation(async () => {
    state.calls.push("getClaims");
    return { data: { claims: claims() }, error: null };
  });
  state.getUser.mockReset().mockImplementation(async () => {
    state.calls.push("getUser");
    return { data: { user: { id: USER } }, error: null };
  });
  state.resolveGrant.mockReset().mockImplementation(async () => {
    state.calls.push("resolveGrant");
    return resolution();
  });
  state.createAdminClient.mockReset().mockImplementation(() => ({
    auth: { getClaims: state.getClaims, getUser: state.getUser },
  }));
  state.fingerprint
    .mockReset()
    .mockImplementation((context: string, value: string) =>
      Buffer.from(`${context}:${value}`),
    );
});

describe("authenticateMcpRequest: order of the checks", () => {
  it("answers 404 and checks nothing when agent access is not deployed", async () => {
    state.env.enabled = false;
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result).toMatchObject({
      reason: "disabled",
      status: 404,
      challenge: null,
    });
    expect(state.createAdminClient).not.toHaveBeenCalled();
  });

  it("asks for sign-in, pointing at the metadata, when there is no token", async () => {
    const result = await refusal(await authenticateMcpRequest(request({})));
    expect(result).toMatchObject({
      reason: "missing_token",
      status: 401,
      cache: "no-store",
    });
    expect(result.challenge).toBe(`Bearer resource_metadata="${METADATA}"`);
    expect(state.createAdminClient).not.toHaveBeenCalled();
  });

  it.each([
    ["another scheme", "Basic dXNlcjpwYXNz"],
    ["an empty token", "Bearer "],
    ["two tokens", `Bearer ${TOKEN} ${TOKEN}`],
    ["not a JWT", "Bearer not-a-jwt"],
    ["characters outside a JWT", "Bearer aaa.bbb.c+c"],
    ["an oversized token", `Bearer ${"a".repeat(MCP_BEARER_MAX_LENGTH)}.b.c`],
  ])("refuses %s before any network call", async (_label, authorization) => {
    const result = await refusal(
      await authenticateMcpRequest(request({ authorization })),
    );
    expect(result).toMatchObject({ reason: "invalid_token", status: 401 });
    expect(result.challenge).toContain('error="invalid_token"');
    expect(result.challenge).toContain(`resource_metadata="${METADATA}"`);
    expect(state.createAdminClient).not.toHaveBeenCalled();
  });

  it("stops at a bad signature without asking Supabase Auth or the database", async () => {
    state.getClaims.mockImplementation(async () => {
      state.calls.push("getClaims");
      return { data: null, error: { message: "Invalid JWT signature" } };
    });
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result).toMatchObject({ reason: "invalid_token", status: 401 });
    expect(state.calls).toEqual(["getClaims"]);
    expect(state.getClaims).toHaveBeenCalledExactlyOnceWith(TOKEN);
  });

  it.each([
    ["another issuer", { iss: "https://evil.example/auth/v1" }],
    ["an issuer with a trailing slash", { iss: `${ISSUER}/` }],
    ["another audience", { aud: "other" }],
    ["an expired token", { exp: Math.floor(Date.now() / 1000) - 1 }],
    ["a service role token", { role: "service_role" }],
    ["a browser session token (no client_id)", { client_id: undefined }],
    ["a client_id that is not a UUID", { client_id: "claude" }],
    ["no session_id", { session_id: undefined }],
    ["a session_id that is not a session", { session_id: "not-a-uuid" }],
    ["no subject", { sub: undefined }],
  ])("refuses %s before the revocation check", async (_label, overrides) => {
    state.getClaims.mockImplementation(async () => {
      state.calls.push("getClaims");
      return { data: { claims: claims(overrides) }, error: null };
    });
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result).toMatchObject({ reason: "invalid_token", status: 401 });
    expect(state.calls).toEqual(["getClaims"]);
  });

  it("accepts an audience list that names authenticated", async () => {
    state.getClaims.mockResolvedValue({
      data: { claims: claims({ aud: ["authenticated"] }) },
      error: null,
    });
    expect((await authenticateMcpRequest(request())).ok).toBe(true);
  });

  it("refuses a token whose session Supabase Auth no longer knows", async () => {
    state.getUser.mockImplementation(async () => {
      state.calls.push("getUser");
      return {
        data: { user: null },
        error: { name: "AuthSessionMissingError" },
      };
    });
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result).toMatchObject({ reason: "invalid_token", status: 401 });
    expect(state.calls).toEqual(["getClaims", "getUser"]);
  });

  it("refuses when Supabase Auth names a different user than the token", async () => {
    state.getUser.mockResolvedValue({
      data: { user: { id: ADMIN } },
      error: null,
    });
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result.reason).toBe("invalid_token");
    expect(state.resolveGrant).not.toHaveBeenCalled();
  });

  it("runs signature, then session, then profile and grant in one read", async () => {
    const result = await authenticateMcpRequest(request());
    expect(result.ok).toBe(true);
    expect(state.calls).toEqual(["getClaims", "getUser", "resolveGrant"]);
    expect(state.getUser).toHaveBeenCalledExactlyOnceWith(TOKEN);
    expect(state.resolveGrant).toHaveBeenCalledExactlyOnceWith(
      {
        userId: USER,
        clientId: CLIENT,
        adminGrantMaxAgeDays: 30,
        // The token's session, so a session from before a revocation is
        // refused after the app is approved again.
        sessionId: SESSION,
        resource: "https://partners.example.test/api/mcp",
      },
      undefined,
    );
  });
});

describe("authenticateMcpRequest: grant and kill switch", () => {
  it.each([
    ["no_grant", { status: "no_grant", grant: null }],
    [
      "revoked",
      {
        status: "revoked",
        grant: grant({ revokedAt: "2026-12-21T10:00:00+00:00" }),
      },
    ],
    // A live grant, but the token belongs to a session from before the
    // current approval (revoked, then approved again) or one that has ended.
    ["session_ended", { status: "session_ended" }],
  ] as const)(
    "sends a caller with status %s back through sign-in (401)",
    async (_s, overrides) => {
      state.resolveGrant.mockResolvedValue(resolution(overrides));
      const result = await refusal(await authenticateMcpRequest(request()));
      expect(result).toMatchObject({ reason: "grant_missing", status: 401 });
      expect(result.challenge).toContain(`resource_metadata="${METADATA}"`);
    },
  );

  it.each([
    ["no_profile", { status: "no_profile", profile: null, grant: null }],
    [
      "inactive",
      { status: "inactive", profile: profile({ access_status: "disabled" }) },
    ],
  ] as const)(
    "refuses an account with status %s outright (403)",
    async (_s, overrides) => {
      state.resolveGrant.mockResolvedValue(resolution(overrides));
      const result = await refusal(await authenticateMcpRequest(request()));
      expect(result).toMatchObject({
        reason: "account_inactive",
        status: 403,
        challenge: null,
      });
      expect(result.body.error).toBe("access_denied");
    },
  );

  it("refuses everyone while the database switch is off (403)", async () => {
    state.resolveGrant.mockResolvedValue(
      resolution({ status: "disabled", enabled: false }),
    );
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result).toMatchObject({ reason: "agent_access_off", status: 403 });
    expect(result.body.error_description).toBe("Agent access is switched off.");
  });

  it("does not trust an ok answer that carries a revoked grant or another profile", async () => {
    state.resolveGrant.mockResolvedValue(
      resolution({ grant: grant({ revokedAt: "2026-12-21T10:00:00+00:00" }) }),
    );
    expect(
      (await refusal(await authenticateMcpRequest(request()))).reason,
    ).toBe("grant_missing");
    state.resolveGrant.mockResolvedValue(
      resolution({ profile: profile({ id: ADMIN }) }),
    );
    expect(
      (await refusal(await authenticateMcpRequest(request()))).reason,
    ).toBe("grant_missing");
  });

  it.each([
    [
      "the signing keys cannot be fetched",
      () => state.getClaims.mockRejectedValue(new Error("fetch failed")),
    ],
    [
      "Supabase Auth cannot be reached",
      () => state.getUser.mockRejectedValue(new Error("fetch failed")),
    ],
    [
      "the database cannot be reached",
      () => state.resolveGrant.mockRejectedValue(new Error("down")),
    ],
  ])("answers 503, not 401, when %s", async (_label, arrange) => {
    arrange();
    const result = await refusal(await authenticateMcpRequest(request()));
    expect(result).toMatchObject({
      reason: "unavailable",
      status: 503,
      challenge: null,
    });
  });
});

describe("authenticateMcpRequest: the verified caller", () => {
  it("describes a partner, with evidence from the request", async () => {
    const result = await authenticateMcpRequest(
      request({
        authorization: `Bearer ${TOKEN}`,
        "user-agent": "ExampleAgent/1.2\t(tab)",
        "x-forwarded-for": "203.0.113.7, 10.0.0.1",
      }),
    );
    if (!result.ok) throw new Error("expected success");
    expect(result.session.actor).toStrictEqual({
      userId: USER,
      role: "investor",
      profile: profile(),
      clientId: CLIENT,
      clientName: "Example App",
      grantId: "f1000000-0000-4000-8000-000000000001",
      sessionId: SESSION,
      mfa: false,
      userAgent: "mcp/Example App ExampleAgent/1.2 (tab)",
      ipFingerprint: `\\x${Buffer.from("ip:203.0.113.7").toString("hex")}`,
    });
    expect(state.fingerprint).toHaveBeenCalledExactlyOnceWith(
      "ip",
      "203.0.113.7",
    );
  });

  it("keeps the web forms' unknown fallback for a missing user agent and address", async () => {
    const result = await authenticateMcpRequest(request());
    if (!result.ok) throw new Error("expected success");
    expect(result.session.actor.userAgent).toBe("mcp/Example App unknown");
    expect(state.fingerprint).toHaveBeenCalledExactlyOnceWith("ip", "unknown");
  });

  it("never counts two-factor for a partner, whatever the grant says", async () => {
    state.resolveGrant.mockResolvedValue(
      resolution({ grant: grant({ mfaFresh: true }) }),
    );
    const result = await authenticateMcpRequest(request());
    if (!result.ok) throw new Error("expected success");
    expect(result.session.actor.mfa).toBe(false);
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    "gives an administrator two-factor only while the grant's approval is fresh (%s)",
    async (mfaFresh, expected) => {
      state.getClaims.mockResolvedValue({
        data: { claims: claims({ sub: ADMIN }) },
        error: null,
      });
      state.getUser.mockResolvedValue({
        data: { user: { id: ADMIN } },
        error: null,
      });
      state.resolveGrant.mockResolvedValue(
        resolution({
          profile: profile({ id: ADMIN, role: "admin" }),
          grant: grant({ mfaFresh }),
        }),
      );
      const result = await authenticateMcpRequest(request());
      if (!result.ok) throw new Error("expected success");
      expect(result.session.actor).toMatchObject({
        role: "admin",
        mfa: expected,
      });
    },
  );

  it("ignores the token's own aal claim", async () => {
    state.getClaims.mockResolvedValue({
      data: { claims: claims({ aal: "aal2" }) },
      error: null,
    });
    const result = await authenticateMcpRequest(request());
    if (!result.ok) throw new Error("expected success");
    expect(result.session.actor.mfa).toBe(false);
  });
});

describe("sessionFor", () => {
  const partner: McpActor = {
    userId: USER,
    role: "investor",
    profile: profile() as McpActor["profile"],
    clientId: CLIENT,
    clientName: "Example App",
    grantId: "f1000000-0000-4000-8000-000000000001",
    sessionId: SESSION,
    mfa: false,
    userAgent: "mcp/Example App unknown",
    ipFingerprint: "\\x00",
  };
  const admin: McpActor = {
    ...partner,
    userId: ADMIN,
    role: "admin",
    profile: profile({ id: ADMIN, role: "admin" }) as McpActor["profile"],
    mfa: true,
  };
  const call = (confirmationConsumed = false) => ({
    confirmationConsumed,
    newRequestId: requestIdSequence(REQUEST).next,
  });

  it("gives a partner tool a branded partner context", async () => {
    const ctx = sessionFor(partner).contextFor("partner", call(true));
    expect(isInvestorCtx(ctx)).toBe(true);
    expect(isAdminCtx(ctx)).toBe(false);
    expect(ctx).toMatchObject({
      userId: USER,
      channel: "mcp",
      clientId: CLIENT,
    });
    expect(await ctx.mfa()).toBe(false);
    expect(await ctx.sessionFresh()).toBe(true);
    expect(await ctx.evidence()).toStrictEqual({
      userAgent: "mcp/Example App unknown",
      ipFingerprint: "\\x00",
    });
    expect(ctx.newRequestId()).toBe(REQUEST);
    expect(ctx.newRequestId()).not.toBe(REQUEST);
  });

  it("reads the service-role client only when a command asks for it", () => {
    const controller = new AbortController();
    const ctx = sessionFor(partner).contextFor("partner", {
      ...call(),
      signal: controller.signal,
    });
    expect(state.createAdminClient).not.toHaveBeenCalled();
    void ctx.db;
    expect(state.createAdminClient).toHaveBeenCalledExactlyOnceWith(
      controller.signal,
    );
  });

  it("does not hand the request's abort signal to a context by itself", () => {
    // A command that changes data must not stop between two writes because
    // the agent's connection dropped: only a signal the wrapper passes for
    // that call (it does so for reads) reaches the database client.
    const controller = new AbortController();
    const session = sessionFor(partner, controller.signal);
    expect(session.signal).toBe(controller.signal);
    const ctx = session.contextFor("partner", call());
    expect(ctx.signal).toBeUndefined();
    void ctx.db;
    expect(state.createAdminClient).toHaveBeenCalledExactlyOnceWith();
  });

  it("refuses an administrator tool to a partner", () => {
    expect(() => sessionFor(partner).contextFor("admin", call())).toThrowError(
      expect.objectContaining({ name: "McpContextError", code: "forbidden" }),
    );
  });

  it("refuses administrator tools when the two-factor approval is stale", () => {
    const stale = sessionFor({ ...admin, mfa: false });
    let error: unknown;
    try {
      stale.contextFor("admin", call());
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(McpContextError);
    expect(error).toMatchObject({ code: "mfa_stale" });
    expect((error as Error).message).toContain("30 days");
    // The same administrator is still a partner.
    expect(isInvestorCtx(stale.contextFor("partner", call()))).toBe(true);
  });

  it("gives an administrator with fresh two-factor both kinds of context", async () => {
    const session = sessionFor(admin);
    const ctx = session.contextFor("admin", call());
    expect(isAdminCtx(ctx)).toBe(true);
    expect(await ctx.mfa()).toBe(true);
    expect(await ctx.sessionFresh()).toBe(false);
    expect(isAdminCtx(session.contextFor("partner", call()))).toBe(false);
  });

  it("cannot be altered after it is built", () => {
    const session = sessionFor(partner);
    expect(Object.isFrozen(session)).toBe(true);
    expect(Object.isFrozen(session.actor)).toBe(true);
  });
});
