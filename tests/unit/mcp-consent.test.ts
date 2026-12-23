import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  calls: [] as string[],
  loadConsentState: vi.fn(),
  saveAuthorizationApproval: vi.fn(),
  redirect: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    state.redirect(to);
    throw new Error(`NEXT_REDIRECT:${to}`);
  },
}));
vi.mock("@/lib/db", () => ({ requestId: () => "request-1" }));
vi.mock("@/lib/mcp/authorization", () => ({
  loadConsentState: (...args: unknown[]) => state.loadConsentState(...args),
  saveAuthorizationApproval: (...args: unknown[]) =>
    state.saveAuthorizationApproval(...args),
}));
vi.mock("@/lib/mcp/store", () => {
  class McpStoreError extends Error {
    code: string | null;
    constructor(_rpc: string, error: { code?: string } | null) {
      super("store");
      this.code = error?.code ?? null;
    }
  }
  return {
    McpStoreError,
  };
});

import {
  approveAgentAccess,
  denyAgentAccess,
} from "@/app/(public)/oauth/consent/[authorizationId]/actions";
import {
  consentPath,
  decideConsent,
  decideViewer,
  denialRedirect,
  parseAuthorizationId,
  redirectTarget,
  type ConsentDecision,
  type ConsentInput,
  type PendingAuthorization,
} from "@/lib/mcp/consent";
import { McpStoreError } from "@/lib/mcp/store";
import type { GrantResolution } from "@/lib/mcp/types";
import { sanitizeNextPath } from "@/lib/redirect";
import { initialActionState } from "@/lib/validation";

const USER = "b0000000-0000-4000-8000-000000000001";
const ADMIN = "a0000000-0000-4000-8000-000000000001";
const CLIENT = "c1000000-0000-4000-8000-000000000001";
const AUTHORIZATION = "6vgtsuj3ryk5txaoay65b4qnwxh2l3w6";
const TRUSTED = ["claude.ai"];

const pending: PendingAuthorization = {
  status: "pending",
  clientId: CLIENT,
  clientName: "Example App",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  scope: "email",
  state: "state-123",
  userId: null,
  consentOnRecord: false,
  expiresAt: "2026-12-23T12:10:00Z",
};

function grant(overrides: Partial<GrantResolution> = {}): GrantResolution {
  return {
    status: "no_grant",
    enabled: true,
    profile: null,
    grant: null,
    ...overrides,
  };
}

function liveGrant(mfaFresh: boolean, clientId = CLIENT): GrantResolution {
  return grant({
    status: "ok",
    grant: {
      id: "f1000000-0000-4000-8000-000000000001",
      clientId,
      clientName: "Example App",
      redirectHost: "claude.ai",
      redirectUri: pending.redirectUri,
      approvedAt: "2026-12-01T00:00:00Z",
      mfaVerifiedAt: mfaFresh ? "2026-12-01T00:00:00Z" : null,
      revokedAt: null,
      lastUsedAt: null,
      mfaFresh,
    },
  });
}

const investor = {
  id: USER,
  role: "investor" as const,
  access_status: "active",
};
const admin = { id: ADMIN, role: "admin" as const, access_status: "active" };

function input(overrides: Partial<ConsentInput> = {}): ConsentInput {
  return {
    envEnabled: true,
    viewer: investor,
    aal2: false,
    authorization: pending,
    grant: grant(),
    trustedHosts: TRUSTED,
    ...overrides,
  };
}

describe("parseAuthorizationId", () => {
  it("accepts the ids Supabase issues and UUID-shaped ids", () => {
    expect(parseAuthorizationId(AUTHORIZATION)).toBe(AUTHORIZATION);
    expect(parseAuthorizationId(CLIENT)).toBe(CLIENT);
  });

  it.each([
    null,
    undefined,
    42,
    "",
    "short",
    "a".repeat(129),
    "abc/../../admin/settings",
    "6vgtsuj3ryk5txaoay65b4qn?next=/admin",
    "6vgtsuj3ryk5txaoay65b4qn wxh2l3w6",
    "6vgtsuj3ryk5txaoay65b4qn%2Fadmin",
  ])("rejects %j", (raw) => {
    expect(parseAuthorizationId(raw)).toBeNull();
  });

  it("builds a consent path the sign-in round trip keeps", () => {
    expect(consentPath(AUTHORIZATION)).toBe(`/oauth/consent/${AUTHORIZATION}`);
    expect(sanitizeNextPath(consentPath(AUTHORIZATION))).toBe(
      consentPath(AUTHORIZATION),
    );
  });
});

describe("redirectTarget", () => {
  it("trusts a listed host over https", () => {
    expect(
      redirectTarget("https://claude.ai/api/mcp/auth_callback", TRUSTED),
    ).toEqual({
      host: "claude.ai",
      label: "claude.ai",
      trusted: true,
    });
    expect(redirectTarget("https://CLAUDE.AI/cb", ["Claude.ai"]).trusted).toBe(
      true,
    );
  });

  it.each([
    ["an unlisted host", "https://evil.example/cb"],
    ["a subdomain of a listed host", "https://app.claude.ai/cb"],
    ["a lookalike that ends with a listed host", "https://notclaude.ai/cb"],
    ["a listed host inside the path", "https://evil.example/claude.ai"],
    ["plain http to a listed host", "http://claude.ai/cb"],
    [
      "a listed host behind user information",
      "https://claude.ai@evil.example/cb",
    ],
    ["user information on a listed host", "https://user:pw@claude.ai/cb"],
  ])("does not trust %s", (_label, uri) => {
    expect(redirectTarget(uri, TRUSTED).trusted).toBe(false);
  });

  it("trusts this machine over http only when it is listed", () => {
    expect(redirectTarget("http://localhost:6274/cb", TRUSTED).trusted).toBe(
      false,
    );
    expect(
      redirectTarget("http://localhost:6274/cb", ["localhost"]).trusted,
    ).toBe(true);
    expect(
      redirectTarget("http://127.0.0.1:6274/cb", ["127.0.0.1"]).trusted,
    ).toBe(true);
    expect(redirectTarget("http://[::1]:6274/cb", ["::1"]).trusted).toBe(true);
  });

  it("shows a custom scheme whole and never trusts it", () => {
    expect(redirectTarget("cursor://claude.ai/callback", TRUSTED)).toEqual({
      host: "claude.ai",
      label: "cursor://claude.ai",
      trusted: false,
    });
  });

  it("shows an address it cannot read as it is", () => {
    expect(redirectTarget("not a url", TRUSTED)).toEqual({
      host: null,
      label: "not a url",
      trusted: false,
    });
    expect(redirectTarget("app:callback", TRUSTED)).toEqual({
      host: null,
      label: "app:callback",
      trusted: false,
    });
  });
});

describe("decideViewer", () => {
  it("checks deployment, sign-in, account status and two-factor in that order", () => {
    expect(
      decideViewer({ envEnabled: false, viewer: null, aal2: false }),
    ).toEqual({
      kind: "not_found",
    });
    expect(
      decideViewer({ envEnabled: false, viewer: admin, aal2: true }),
    ).toEqual({
      kind: "not_found",
    });
    expect(
      decideViewer({ envEnabled: true, viewer: null, aal2: false }),
    ).toEqual({
      kind: "sign_in",
    });
    expect(
      decideViewer({
        envEnabled: true,
        viewer: { ...admin, access_status: "disabled" },
        aal2: false,
      }),
    ).toEqual({ kind: "no_access" });
    expect(
      decideViewer({ envEnabled: true, viewer: admin, aal2: false }),
    ).toEqual({
      kind: "two_factor",
    });
    expect(
      decideViewer({ envEnabled: true, viewer: admin, aal2: true }),
    ).toBeNull();
    expect(
      decideViewer({ envEnabled: true, viewer: investor, aal2: false }),
    ).toBeNull();
  });
});

describe("decideConsent", () => {
  it("does not look at the request before the viewer is allowed to ask", () => {
    expect(decideConsent(input({ envEnabled: false })).kind).toBe("not_found");
    expect(decideConsent(input({ viewer: null })).kind).toBe("sign_in");
    expect(decideConsent(input({ viewer: admin, aal2: false })).kind).toBe(
      "two_factor",
    );
    expect(
      decideConsent(
        input({ viewer: { ...investor, access_status: "pending" } }),
      ).kind,
    ).toBe("no_access");
  });

  it("refuses when the request or the grant could not be read", () => {
    expect(decideConsent(input({ authorization: null })).kind).toBe(
      "unavailable",
    );
    expect(
      decideConsent(input({ authorization: { status: "unavailable" } })).kind,
    ).toBe("unavailable");
    expect(decideConsent(input({ grant: null })).kind).toBe("unavailable");
  });

  it.each(["expired", "closed", "not_found"] as const)(
    "shows the expired state for a %s request",
    (status) => {
      expect(decideConsent(input({ authorization: { status } })).kind).toBe(
        "expired",
      );
    },
  );

  it("refuses a request tied to another account", () => {
    expect(
      decideConsent(input({ authorization: { ...pending, userId: ADMIN } }))
        .kind,
    ).toBe("other_account");
    expect(
      decideConsent(input({ authorization: { ...pending, userId: USER } }))
        .kind,
    ).toBe("ask");
  });

  it("honours the administrators' switch even over a live grant", () => {
    expect(
      decideConsent(input({ grant: grant({ enabled: false }) })).kind,
    ).toBe("switched_off");
    expect(
      decideConsent(input({ grant: grant({ status: "disabled" }) })).kind,
    ).toBe("switched_off");
    expect(
      decideConsent(input({ grant: { ...liveGrant(true), enabled: false } }))
        .kind,
    ).toBe("switched_off");
  });

  it("refuses an account the database says is not active", () => {
    expect(
      decideConsent(input({ grant: grant({ status: "inactive" }) })).kind,
    ).toBe("no_access");
    expect(
      decideConsent(input({ grant: grant({ status: "no_profile" }) })).kind,
    ).toBe("no_access");
  });

  it("asks a partner the first time, and flags an unlisted host", () => {
    expect(decideConsent(input())).toMatchObject({
      kind: "ask",
      unrecognised: false,
      isAdmin: false,
      target: { host: "claude.ai", trusted: true },
    });
    expect(
      decideConsent(
        input({
          authorization: { ...pending, redirectUri: "https://evil.example/cb" },
        }),
      ),
    ).toMatchObject({ kind: "ask", unrecognised: true });
  });

  it("asks again after a revoke, even though Supabase remembers the consent", () => {
    expect(
      decideConsent(
        input({
          authorization: { ...pending, consentOnRecord: true },
          grant: grant({ status: "revoked" }),
        }),
      ).kind,
    ).toBe("ask");
    const revoked = liveGrant(false);
    expect(
      decideConsent(
        input({
          grant: {
            ...revoked,
            grant: revoked.grant && {
              ...revoked.grant,
              revokedAt: "2026-12-20T00:00:00Z",
            },
          },
        }),
      ).kind,
    ).toBe("ask");
  });

  it("continues silently for a partner whose grant is live for this app", () => {
    expect(decideConsent(input({ grant: liveGrant(false) })).kind).toBe(
      "continue",
    );
  });

  it("shows the screen when a live grant was approved for a different address", () => {
    // One app, two registered redirect addresses: approved once through this
    // machine, then asked for again with a host the person never saw. Supabase
    // Auth would issue the code to it at once; the portal must ask first.
    const approvedLocally = liveGrant(false);
    const localGrant = {
      ...approvedLocally,
      grant: approvedLocally.grant && {
        ...approvedLocally.grant,
        redirectHost: "localhost",
        redirectUri: "http://localhost:9999/cb",
      },
    };
    const trustedHosts = ["claude.ai", "localhost"];
    expect(
      decideConsent(
        input({
          trustedHosts,
          grant: localGrant,
          authorization: {
            ...pending,
            consentOnRecord: true,
            redirectUri: "https://evil.example/cb",
          },
        }),
      ),
    ).toMatchObject({
      kind: "ask",
      unrecognised: true,
      target: { host: "evil.example" },
    });
    // A different recognised host is shown again too.
    expect(
      decideConsent(input({ trustedHosts, grant: localGrant })),
    ).toMatchObject({ kind: "ask", unrecognised: false });
    expect(
      decideConsent(
        input({
          trustedHosts,
          grant: localGrant,
          authorization: {
            ...pending,
            redirectUri: "http://localhost:9999/other",
          },
        }),
      ).kind,
    ).toBe("ask");
    // The address that was approved still continues.
    expect(
      decideConsent(
        input({
          trustedHosts,
          grant: localGrant,
          authorization: {
            ...pending,
            redirectUri: "http://localhost:9999/cb",
          },
        }),
      ).kind,
    ).toBe("continue");
  });

  it("never continues silently to an address that is not recognised", () => {
    // A partner may approve an unlisted host after the warning, but each new
    // connection to it shows the warning again. A custom scheme never counts
    // as the same address: its "host" proves nothing.
    const base = liveGrant(false);
    const withHost = (redirectHost: string | null) => ({
      ...base,
      grant: base.grant && {
        ...base.grant,
        redirectHost,
        redirectUri: redirectHost ? `https://${redirectHost}/cb` : null,
      },
    });
    expect(
      decideConsent(
        input({
          grant: withHost("evil.example"),
          authorization: { ...pending, redirectUri: "https://evil.example/cb" },
        }),
      ),
    ).toMatchObject({ kind: "ask", unrecognised: true });
    expect(
      decideConsent(
        input({
          grant: withHost("claude.ai"),
          authorization: { ...pending, redirectUri: "myapp://claude.ai/cb" },
        }),
      ),
    ).toMatchObject({ kind: "ask", unrecognised: true });
    expect(
      decideConsent(input({ grant: withHost(null) })).kind,
    ).toBe("ask");
  });

  it("does not continue on a grant for a different app", () => {
    expect(
      decideConsent(
        input({
          grant: liveGrant(false, "c2000000-0000-4000-8000-000000000002"),
        }),
      ).kind,
    ).toBe("ask");
  });

  it("blocks an administrator from an unlisted host, whatever the grant says", () => {
    const authorization = {
      ...pending,
      redirectUri: "https://evil.example/cb",
    };
    expect(
      decideConsent(input({ viewer: admin, aal2: true, authorization })).kind,
    ).toBe("blocked");
    expect(
      decideConsent(
        input({
          viewer: admin,
          aal2: true,
          authorization,
          grant: liveGrant(true),
        }),
      ).kind,
    ).toBe("blocked");
  });

  it("asks an administrator again once the two-factor approval is too old", () => {
    expect(
      decideConsent(
        input({ viewer: admin, aal2: true, grant: liveGrant(false) }),
      ),
    ).toMatchObject({ kind: "ask", isAdmin: true, unrecognised: false });
    expect(
      decideConsent(
        input({ viewer: admin, aal2: true, grant: liveGrant(true) }),
      ).kind,
    ).toBe("continue");
  });
});

describe("denialRedirect", () => {
  it("tells the app no, keeping its state and its own query", () => {
    const url = new URL(
      denialRedirect({
        redirectUri: "https://claude.ai/cb?keep=1",
        state: "s 1&x",
      }) ?? "",
    );
    expect(url.origin + url.pathname).toBe("https://claude.ai/cb");
    expect(url.searchParams.get("keep")).toBe("1");
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("s 1&x");
    expect(url.searchParams.has("code")).toBe(false);
  });

  it("leaves state out when the app sent none, and gives up on a bad address", () => {
    expect(
      new URL(
        denialRedirect({ redirectUri: "https://claude.ai/cb", state: null }) ??
          "",
      ).searchParams.has("state"),
    ).toBe(false);
    expect(denialRedirect({ redirectUri: "not a url", state: "s" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Approve and Deny

type OAuthResult = { data: unknown; error: unknown };

function supabaseMock() {
  const mock = {
    listFactors: vi.fn(async () => {
      state.calls.push("listFactors");
      return {
        data: { totp: [{ id: "factor-1", status: "verified" }] },
        error: null,
      } as OAuthResult;
    }),
    challenge: vi.fn(async () => {
      state.calls.push("challenge");
      return { data: { id: "challenge-1" }, error: null } as OAuthResult;
    }),
    verify: vi.fn(async () => {
      state.calls.push("verify");
      return { data: {}, error: null } as OAuthResult;
    }),
    details: vi.fn(async () => {
      state.calls.push("details");
      return {
        data: {
          authorization_id: AUTHORIZATION,
          client: { id: CLIENT, name: "Example App" },
        },
        error: null,
      } as OAuthResult;
    }),
    approve: vi.fn(async () => {
      state.calls.push("approve");
      return {
        data: { redirect_url: "https://claude.ai/cb?code=abc&state=state-123" },
        error: null,
      } as OAuthResult;
    }),
    deny: vi.fn(async () => {
      state.calls.push("deny");
      return {
        data: {
          redirect_url:
            "https://claude.ai/cb?error=access_denied&state=state-123",
        },
        error: null,
      } as OAuthResult;
    }),
  };
  const client = {
    auth: {
      mfa: {
        listFactors: mock.listFactors,
        challenge: mock.challenge,
        verify: mock.verify,
      },
      oauth: {
        getAuthorizationDetails: mock.details,
        approveAuthorization: mock.approve,
        denyAuthorization: mock.deny,
      },
    },
  };
  return { mock, client };
}

function request(
  kind: "ask" | "continue" | "blocked",
  options: { isAdmin?: boolean; authorization?: PendingAuthorization } = {},
): ConsentDecision {
  const authorization = options.authorization ?? pending;
  const base = {
    authorization,
    target: redirectTarget(authorization.redirectUri, TRUSTED),
    isAdmin: options.isAdmin ?? false,
  };
  return kind === "ask"
    ? { kind, unrecognised: false, ...base }
    : { kind, ...base };
}

function form(fields: Record<string, string> = {}) {
  const data = new FormData();
  data.set("authorizationId", AUTHORIZATION);
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function load(decision: ConsentDecision, profileId: string | null = USER) {
  const supabase = supabaseMock();
  state.loadConsentState.mockResolvedValue({
    decision,
    profile: profileId ? { id: profileId } : null,
    supabase: profileId ? supabase.client : null,
  });
  return supabase.mock;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.calls = [];
  state.saveAuthorizationApproval.mockImplementation(async () => {
    state.calls.push("saveAuthorizationApproval");
    return true;
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("approveAgentAccess", () => {
  it("refuses a bad id without reading anything", async () => {
    const result = await approveAgentAccess(
      initialActionState,
      form({ authorizationId: "../admin" }),
    );
    expect(result).toMatchObject({ ok: false });
    expect(state.loadConsentState).not.toHaveBeenCalled();
  });

  it("reads the state again from the id alone, ignoring other form fields", async () => {
    const mock = load(request("ask"));
    await expect(
      approveAgentAccess(
        initialActionState,
        form({
          clientId: "c9000000-0000-4000-8000-000000000009",
          isAdmin: "false",
        }),
      ),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.loadConsentState).toHaveBeenCalledWith(AUTHORIZATION);
    expect(mock.approve).toHaveBeenCalledWith(AUTHORIZATION, {
      skipBrowserRedirect: true,
    });
    expect(state.saveAuthorizationApproval).toHaveBeenCalledWith(
      AUTHORIZATION,
      USER,
      expect.objectContaining({ authorization: pending, isAdmin: false }),
      true,
    );
  });

  it.each([
    [{ kind: "not_found" }, "switched off"],
    [{ kind: "sign_in" }, "sign-in has ended"],
    [{ kind: "no_access" }, "does not currently have portal access"],
    [{ kind: "two_factor" }, "two-factor"],
    [{ kind: "switched_off" }, "switched off"],
    [{ kind: "expired" }, "expired"],
    [{ kind: "unavailable" }, "could not be checked"],
    [{ kind: "other_account" }, "different account"],
  ] as [ConsentDecision, string][])(
    "approves nothing when the decision is $kind",
    async (decision, words) => {
      const mock = load(decision);
      const result = await approveAgentAccess(
        initialActionState,
        form({ code: "123456" }),
      );
      expect(result?.ok).toBe(false);
      expect(result?.message).toContain(words);
      expect(mock.details).not.toHaveBeenCalled();
      expect(mock.approve).not.toHaveBeenCalled();
      expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
      expect(state.redirect).not.toHaveBeenCalled();
    },
  );

  it("never approves for an administrator from an unlisted host", async () => {
    const mock = load(
      request("blocked", {
        isAdmin: true,
        authorization: { ...pending, redirectUri: "https://evil.example/cb" },
      }),
      ADMIN,
    );
    const result = await approveAgentAccess(
      initialActionState,
      form({ code: "123456" }),
    );
    expect(result).toMatchObject({ ok: false });
    expect(result?.message).toContain("approved list");
    expect(mock.verify).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
    expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
  });

  it("approves, records the grant, then sends a partner back to the app", async () => {
    const mock = load(request("ask"));
    await expect(
      approveAgentAccess(initialActionState, form()),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.calls).toEqual([
      "details",
      "approve",
      "saveAuthorizationApproval",
    ]);
    expect(mock.listFactors).not.toHaveBeenCalled();
    expect(state.redirect).toHaveBeenCalledWith(
      "https://claude.ai/cb?code=abc&state=state-123",
    );
  });

  it("uses the address Supabase returns when it already remembers the consent", async () => {
    const mock = load(
      request("ask", { authorization: { ...pending, consentOnRecord: true } }),
    );
    mock.details.mockImplementation(async () => {
      state.calls.push("details");
      return {
        data: { redirect_url: "https://claude.ai/cb?code=remembered" },
        error: null,
      };
    });
    await expect(
      approveAgentAccess(initialActionState, form()),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.calls).toEqual(["details", "saveAuthorizationApproval"]);
    expect(mock.approve).not.toHaveBeenCalled();
    expect(state.redirect).toHaveBeenCalledWith(
      "https://claude.ai/cb?code=remembered",
    );
  });

  it.each(["", "12345", "1234567", "abcdef", "12345a"])(
    "asks an administrator for a six-digit code before anything else (%j)",
    async (code) => {
      const mock = load(request("ask", { isAdmin: true }), ADMIN);
      const result = await approveAgentAccess(
        initialActionState,
        form({ code }),
      );
      expect(result).toMatchObject({
        ok: false,
        fieldErrors: { code: expect.any(Array) },
      });
      expect(state.calls).toEqual([]);
      expect(mock.approve).not.toHaveBeenCalled();
    },
  );

  it("verifies an administrator's code in this request, then approves with two-factor", async () => {
    const mock = load(request("ask", { isAdmin: true }), ADMIN);
    await expect(
      approveAgentAccess(initialActionState, form({ code: "123 456" })),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.calls).toEqual([
      "listFactors",
      "challenge",
      "verify",
      "details",
      "approve",
      "saveAuthorizationApproval",
    ]);
    expect(mock.verify).toHaveBeenCalledWith({
      factorId: "factor-1",
      challengeId: "challenge-1",
      code: "123456",
    });
    expect(state.saveAuthorizationApproval).toHaveBeenCalledWith(
      AUTHORIZATION,
      ADMIN,
      expect.objectContaining({ isAdmin: true }),
      true,
    );
  });

  it("asks an administrator for a code even when the grant would continue", async () => {
    const mock = load(request("continue", { isAdmin: true }), ADMIN);
    const result = await approveAgentAccess(initialActionState, form());
    expect(result).toMatchObject({ ok: false });
    expect(mock.details).not.toHaveBeenCalled();
  });

  it("stops at a rejected code: nothing approved, nothing recorded", async () => {
    const mock = load(request("ask", { isAdmin: true }), ADMIN);
    mock.verify.mockResolvedValue({
      data: null,
      error: { code: "mfa_verification_failed" },
    });
    const result = await approveAgentAccess(
      initialActionState,
      form({ code: "000000" }),
    );
    expect(result).toMatchObject({
      ok: false,
      fieldErrors: { code: ["That code was not accepted."] },
    });
    expect(mock.details).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
    expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
  });

  it("stops when the administrator has no verified authenticator", async () => {
    const mock = load(request("ask", { isAdmin: true }), ADMIN);
    mock.listFactors.mockResolvedValue({
      data: { totp: [{ id: "factor-0", status: "unverified" }] },
      error: null,
    });
    const result = await approveAgentAccess(
      initialActionState,
      form({ code: "123456" }),
    );
    expect(result?.ok).toBe(false);
    expect(result?.message).toContain("authenticator app");
    expect(mock.challenge).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("stops when the challenge cannot be created", async () => {
    const mock = load(request("ask", { isAdmin: true }), ADMIN);
    mock.challenge.mockResolvedValue({ data: null, error: { status: 500 } });
    const result = await approveAgentAccess(
      initialActionState,
      form({ code: "123456" }),
    );
    expect(result?.ok).toBe(false);
    expect(mock.verify).not.toHaveBeenCalled();
    expect(mock.approve).not.toHaveBeenCalled();
  });

  it("records no grant when Supabase no longer knows the request", async () => {
    const mock = load(request("ask"));
    mock.details.mockResolvedValue({
      data: null,
      error: { status: 404, code: "oauth_authorization_not_found" },
    });
    const result = await approveAgentAccess(initialActionState, form());
    expect(result?.ok).toBe(false);
    expect(result?.message).toContain("expired");
    expect(mock.approve).not.toHaveBeenCalled();
    expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
  });

  it("refuses when Supabase describes a different app than the one shown", async () => {
    const mock = load(request("ask"));
    mock.details.mockResolvedValue({
      data: { client: { id: "c9000000-0000-4000-8000-000000000009" } },
      error: null,
    });
    const result = await approveAgentAccess(initialActionState, form());
    expect(result?.ok).toBe(false);
    expect(mock.approve).not.toHaveBeenCalled();
    expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
  });

  it("records no grant when the approval fails", async () => {
    const mock = load(request("ask"));
    mock.approve.mockResolvedValue({ data: null, error: { status: 400 } });
    const result = await approveAgentAccess(initialActionState, form());
    expect(result?.ok).toBe(false);
    expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
    expect(state.redirect).not.toHaveBeenCalled();
  });

  it("does not send the person back when the grant cannot be saved", async () => {
    load(request("ask"));
    state.saveAuthorizationApproval.mockRejectedValue(
      new McpStoreError("mcp_record_oauth_approval", { code: "XX000" }),
    );
    const result = await approveAgentAccess(initialActionState, form());
    expect(result?.ok).toBe(false);
    expect(result?.message).toContain("could not be saved");
    expect(state.redirect).not.toHaveBeenCalled();
  });

  it("says so when the switch went off between the screen and the approval", async () => {
    load(request("ask"));
    state.saveAuthorizationApproval.mockRejectedValue(
      new McpStoreError("mcp_record_oauth_approval", { code: "55000" }),
    );
    const result = await approveAgentAccess(initialActionState, form());
    expect(result).toEqual({
      ok: false,
      message: "Agent access is switched off.",
    });
    expect(state.redirect).not.toHaveBeenCalled();
  });

  it("logs provider codes only", async () => {
    const mock = load(request("ask"));
    mock.approve.mockResolvedValue({
      data: null,
      error: { status: 400, code: "bad", message: "secret detail abc" },
    });
    await approveAgentAccess(initialActionState, form());
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(
      "secret detail",
    );
  });
});

describe("denyAgentAccess", () => {
  it("refuses a bad id without reading anything", async () => {
    expect(
      await denyAgentAccess(initialActionState, form({ authorizationId: "x" })),
    ).toMatchObject({
      ok: false,
    });
    expect(state.loadConsentState).not.toHaveBeenCalled();
  });

  it("asks Supabase to deny when no consent is on record", async () => {
    const mock = load(request("ask"));
    await expect(denyAgentAccess(initialActionState, form())).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(state.calls).toEqual(["details", "deny"]);
    expect(mock.deny).toHaveBeenCalledWith(AUTHORIZATION, {
      skipBrowserRedirect: true,
    });
    expect(state.redirect).toHaveBeenCalledWith(
      "https://claude.ai/cb?error=access_denied&state=state-123",
    );
    expect(state.saveAuthorizationApproval).not.toHaveBeenCalled();
  });

  it("never asks Supabase when a consent is on record, because asking would approve", async () => {
    const mock = load(
      request("ask", { authorization: { ...pending, consentOnRecord: true } }),
    );
    await expect(denyAgentAccess(initialActionState, form())).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(mock.details).not.toHaveBeenCalled();
    expect(mock.deny).not.toHaveBeenCalled();
    const sent = new URL(state.redirect.mock.calls[0][0]);
    expect(sent.origin + sent.pathname).toBe(
      "https://claude.ai/api/mcp/auth_callback",
    );
    expect(sent.searchParams.get("error")).toBe("access_denied");
    expect(sent.searchParams.get("state")).toBe("state-123");
    expect(sent.searchParams.has("code")).toBe(false);
  });

  it("drops a code Supabase issued anyway and still answers no", async () => {
    const mock = load(request("ask"));
    mock.details.mockResolvedValue({
      data: { redirect_url: "https://claude.ai/cb?code=leaked" },
      error: null,
    });
    await expect(denyAgentAccess(initialActionState, form())).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(mock.deny).not.toHaveBeenCalled();
    const sent = new URL(state.redirect.mock.calls[0][0]);
    expect(sent.searchParams.has("code")).toBe(false);
    expect(sent.searchParams.get("error")).toBe("access_denied");
  });

  it("answers no by itself when Supabase cannot", async () => {
    const mock = load(request("ask"));
    mock.deny.mockResolvedValue({ data: null, error: { status: 500 } });
    await expect(denyAgentAccess(initialActionState, form())).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(
      new URL(state.redirect.mock.calls[0][0]).searchParams.get("error"),
    ).toBe("access_denied");
  });

  it("lets a blocked administrator say no", async () => {
    const mock = load(
      request("blocked", {
        isAdmin: true,
        authorization: {
          ...pending,
          redirectUri: "https://evil.example/cb",
          consentOnRecord: true,
        },
      }),
      ADMIN,
    );
    await expect(denyAgentAccess(initialActionState, form())).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(mock.details).not.toHaveBeenCalled();
    expect(state.redirect.mock.calls[0][0]).toContain(
      "https://evil.example/cb?error=",
    );
  });

  it("ends on the page when the app's address cannot be read", async () => {
    load(
      request("ask", {
        authorization: {
          ...pending,
          redirectUri: "not a url",
          consentOnRecord: true,
        },
      }),
    );
    expect(await denyAgentAccess(initialActionState, form())).toEqual({
      ok: true,
      message: "Nothing was approved. You can close this page.",
    });
    expect(state.redirect).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "sign_in" },
    { kind: "expired" },
    { kind: "other_account" },
    { kind: "switched_off" },
  ] as ConsentDecision[])(
    "does nothing when the decision is $kind",
    async (decision) => {
      const mock = load(decision);
      expect(await denyAgentAccess(initialActionState, form())).toMatchObject({
        ok: false,
      });
      expect(mock.details).not.toHaveBeenCalled();
      expect(state.redirect).not.toHaveBeenCalled();
    },
  );
});
