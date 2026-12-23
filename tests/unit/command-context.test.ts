import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  isAdminCtx,
  isInvestorCtx,
  mcpContext,
  requestIdSequence,
  webContext,
  type AdminCtx,
  type CommandDb,
  type CommandProfile,
  type InvestorCtx,
  type McpContextInput,
  type WebContextSource,
} from "@/lib/commands/context";
import type { requestId, toBytea } from "@/lib/db";
import type { fingerprintRequestValue } from "@/lib/security/crypto";
import type { createAdminClient } from "@/lib/supabase/admin";
import type { createClient } from "@/lib/supabase/server";
import type { headers } from "next/headers";

// The real server functions fit the source a Server Action hands over.
// Checked by the compiler only (these imports are erased).
type RealSource = {
  createAdminClient: typeof createAdminClient;
  createClient: typeof createClient;
  requestId: typeof requestId;
  headers: typeof headers;
  toBytea: typeof toBytea;
  fingerprintRequestValue: typeof fingerprintRequestValue;
};
const realSourceFits = (source: RealSource): WebContextSource => source;
// A partner context is not an administrator context, and nothing else is either.
// @ts-expect-error an investor context cannot be passed where an administrator is required
const investorIsNotAdmin = (ctx: InvestorCtx): AdminCtx => ctx;
// @ts-expect-error a look-alike object is not a context
const lookAlikeIsNotContext = (value: { userId: string }): InvestorCtx => value;
const adminIsInvestor = (ctx: AdminCtx): InvestorCtx => ctx;

const partner = {
  id: "b0000000-0000-4000-8000-000000000001",
  role: "investor",
  access_status: "active",
  legal_name: "Test Partner",
} as CommandProfile;
const admin = {
  id: "a0000000-0000-4000-8000-000000000001",
  role: "admin",
  access_status: "active",
  legal_name: "Test Admin",
} as CommandProfile;

function sessionClient(options: { iat?: number; level?: string | null }) {
  const getClaims = vi.fn(async () => ({
    data: options.iat === undefined ? null : { claims: { iat: options.iat } },
  }));
  const getAuthenticatorAssuranceLevel = vi.fn(async () => ({
    data: { currentLevel: options.level ?? null },
  }));
  return {
    client: { auth: { getClaims, mfa: { getAuthenticatorAssuranceLevel } } },
    getClaims,
    getAuthenticatorAssuranceLevel,
  };
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

describe("web context", () => {
  it("is lazy: building it calls nothing", () => {
    const source = {
      createAdminClient: vi.fn(),
      createClient: vi.fn(),
      requestId: vi.fn(),
      headers: vi.fn(),
      toBytea: vi.fn(),
      fingerprintRequestValue: vi.fn(),
    };
    const ctx = webContext.investor(partner, source);
    expect(ctx.userId).toBe(partner.id);
    expect(ctx.profile).toBe(partner);
    expect(ctx.channel).toBe("web");
    expect(ctx.clientId).toBeNull();
    expect(ctx.signal).toBeUndefined();
    for (const fn of Object.values(source)) expect(fn).not.toHaveBeenCalled();
  });

  it("accepts the partial profiles existing tests resolve", () => {
    const ctx = webContext.admin({ id: "admin-1" } as CommandProfile);
    expect(ctx.userId).toBe("admin-1");
    expect(isAdminCtx(ctx)).toBe(true);
  });

  it("makes one service client per read of db, with no argument when there is no signal", () => {
    const first = {} as CommandDb;
    const second = {} as CommandDb;
    const create = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const ctx = webContext.admin(admin, { createAdminClient: create });
    expect(create).not.toHaveBeenCalled();
    expect(ctx.db).toBe(first);
    expect(ctx.db).toBe(second);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls).toStrictEqual([[], []]);
  });

  it("passes the abort signal to the service client", () => {
    const controller = new AbortController();
    const create = vi.fn();
    const ctx = webContext.admin(admin, {
      createAdminClient: create,
      signal: controller.signal,
    });
    void ctx.db;
    expect(ctx.signal).toBe(controller.signal);
    expect(create).toHaveBeenCalledExactlyOnceWith(controller.signal);
  });

  it("mfa() reads the session's assurance level when asked", async () => {
    const aal2 = sessionClient({ level: "aal2" });
    const createClient = vi.fn(async () => aal2.client);
    const ctx = webContext.admin(admin, { createClient });
    expect(createClient).not.toHaveBeenCalled();
    expect(await ctx.mfa()).toBe(true);
    expect(createClient).toHaveBeenCalledTimes(1);
    expect(aal2.getClaims).not.toHaveBeenCalled();

    const aal1 = sessionClient({ level: "aal1" });
    expect(
      await webContext.admin(admin, { createClient: async () => aal1.client }).mfa(),
    ).toBe(false);
    const none = { auth: { getClaims: vi.fn(), mfa: { getAuthenticatorAssuranceLevel: async () => ({ data: null }) } } };
    expect(
      await webContext.admin(admin, { createClient: async () => none }).mfa(),
    ).toBe(false);
  });

  it("sessionFresh() is true for a partner session issued within ten minutes", async () => {
    const fresh = sessionClient({ iat: nowSeconds() - 30 });
    const ctx = webContext.investor(partner, { createClient: async () => fresh.client });
    expect(await ctx.sessionFresh()).toBe(true);
    expect(fresh.getAuthenticatorAssuranceLevel).not.toHaveBeenCalled();
  });

  it("sessionFresh() is false for an old or unreadable session", async () => {
    for (const iat of [nowSeconds() - 601, 0, undefined]) {
      const stale = sessionClient({ iat, level: "aal2" });
      const ctx = webContext.admin(admin, { createClient: async () => stale.client });
      expect(await ctx.sessionFresh()).toBe(false);
      expect(stale.getAuthenticatorAssuranceLevel).not.toHaveBeenCalled();
    }
  });

  it("sessionFresh() also needs two-factor for an administrator", async () => {
    const aal1 = sessionClient({ iat: nowSeconds() - 30, level: "aal1" });
    expect(
      await webContext.admin(admin, { createClient: async () => aal1.client }).sessionFresh(),
    ).toBe(false);
    const aal2 = sessionClient({ iat: nowSeconds() - 30, level: "aal2" });
    expect(
      await webContext.admin(admin, { createClient: async () => aal2.client }).sessionFresh(),
    ).toBe(true);
    // The partner-only actions pass "investor" whatever the profile says.
    expect(
      await webContext.admin(admin, { createClient: async () => aal1.client }).sessionFresh("investor"),
    ).toBe(true);
  });

  it("evidence() reads the request headers when asked", async () => {
    const headers = vi.fn(
      async () =>
        new Headers({
          "x-forwarded-for": "203.0.113.7, 10.0.0.1",
          "user-agent": "Test Browser",
        }),
    );
    const fingerprintRequestValue = vi.fn(() => Buffer.from("ab", "hex"));
    const toBytea = vi.fn((value: Buffer) => `\\x${value.toString("hex")}`);
    const ctx = webContext.investor(partner, { headers, toBytea, fingerprintRequestValue });
    expect(headers).not.toHaveBeenCalled();
    expect(await ctx.evidence()).toStrictEqual({
      userAgent: "Test Browser",
      ipFingerprint: "\\xab",
    });
    expect(fingerprintRequestValue).toHaveBeenCalledExactlyOnceWith("ip", "203.0.113.7");
  });

  it("evidence() falls back to unknown, never null", async () => {
    const fingerprintRequestValue = vi.fn(() => Buffer.from("cd", "hex"));
    const ctx = webContext.investor(partner, {
      headers: async () => new Headers(),
      toBytea: (value) => `\\x${value.toString("hex")}`,
      fingerprintRequestValue,
    });
    expect(await ctx.evidence()).toStrictEqual({
      userAgent: "unknown",
      ipFingerprint: "\\xcd",
    });
    expect(fingerprintRequestValue).toHaveBeenCalledExactlyOnceWith("ip", "unknown");
  });

  it("newRequestId() makes one requestId() call each time", () => {
    const requestId = vi.fn().mockReturnValueOnce("request-1").mockReturnValueOnce("request-2");
    const ctx = webContext.investor(partner, { requestId });
    expect(requestId).not.toHaveBeenCalled();
    expect(ctx.newRequestId()).toBe("request-1");
    expect(ctx.newRequestId()).toBe("request-2");
  });

  it("says which function is missing when a member is used without its source", async () => {
    const ctx = webContext.investor(partner);
    expect(() => ctx.db).toThrow("The web context was built without createAdminClient.");
    expect(() => ctx.newRequestId()).toThrow("without requestId");
    await expect(ctx.mfa()).rejects.toThrow("without createClient");
    await expect(ctx.sessionFresh()).rejects.toThrow("without createClient");
    await expect(ctx.evidence()).rejects.toThrow("without headers");
  });
});

function mcpInput(overrides: Partial<McpContextInput> = {}): McpContextInput {
  return {
    profile: partner,
    clientId: "c1000000-0000-4000-8000-000000000001",
    createAdminClient: vi.fn(() => ({}) as CommandDb),
    mfa: false,
    confirmationConsumed: false,
    evidence: { userAgent: "mcp/Test Client test-agent/1.0", ipFingerprint: "\\xab" },
    newRequestId: requestIdSequence("call-1").next,
    ...overrides,
  };
}

describe("mcp context", () => {
  it("answers from the values the auth module verified", async () => {
    const input = mcpInput();
    const ctx = mcpContext.investor(input);
    expect(ctx.channel).toBe("mcp");
    expect(ctx.clientId).toBe(input.clientId);
    expect(ctx.userId).toBe(partner.id);
    expect(await ctx.mfa()).toBe(false);
    expect(await ctx.sessionFresh()).toBe(false);
    expect(await ctx.evidence()).toStrictEqual(input.evidence);
    expect(ctx.newRequestId()).toBe("call-1");
    expect(input.createAdminClient).not.toHaveBeenCalled();
    void ctx.db;
    expect(input.createAdminClient).toHaveBeenCalledExactlyOnceWith();
  });

  it("sessionFresh() means the per-action code was consumed", async () => {
    const ctx = mcpContext.investor(mcpInput({ confirmationConsumed: true }));
    expect(await ctx.sessionFresh()).toBe(true);
    expect(await ctx.sessionFresh("admin")).toBe(true);
    expect(await ctx.mfa()).toBe(false);
  });

  it("mfa() is the grant's two-factor state", async () => {
    const ctx = mcpContext.admin(mcpInput({ profile: admin, mfa: true }));
    expect(await ctx.mfa()).toBe(true);
    expect(await ctx.sessionFresh()).toBe(false);
    expect(isAdminCtx(ctx)).toBe(true);
  });

  it("keeps the unknown fallback for evidence", async () => {
    const ctx = mcpContext.investor(
      mcpInput({ evidence: { userAgent: "", ipFingerprint: "\\xab" } }),
    );
    expect((await ctx.evidence()).userAgent).toBe("unknown");
  });

  it("refuses to build for anything the auth module should have refused", () => {
    expect(() => mcpContext.admin(mcpInput())).toThrow("needs an administrator");
    expect(() =>
      mcpContext.investor(
        mcpInput({ profile: { ...partner, access_status: "disabled" } as CommandProfile }),
      ),
    ).toThrow("needs an active account");
    expect(() => mcpContext.investor(mcpInput({ clientId: "" }))).toThrow("needs its OAuth client");
  });

  it("lets an administrator's agent use partner tools", () => {
    const ctx = mcpContext.investor(mcpInput({ profile: admin }));
    expect(isInvestorCtx(ctx)).toBe(true);
    expect(isAdminCtx(ctx)).toBe(false);
  });
});

describe("the brand", () => {
  it("marks only contexts built by the two entry points", () => {
    const investor = webContext.investor(partner);
    const administrator = webContext.admin(admin);
    expect(isInvestorCtx(investor)).toBe(true);
    expect(isAdminCtx(investor)).toBe(false);
    expect(isInvestorCtx(administrator)).toBe(true);
    expect(isAdminCtx(administrator)).toBe(true);
    expect(adminIsInvestor(administrator)).toBe(administrator);
  });

  it("cannot be copied, forged or changed", () => {
    const administrator = webContext.admin(admin, {
      createAdminClient: () => ({}) as CommandDb,
    });
    expect(isAdminCtx({ ...administrator })).toBe(false);
    expect(isInvestorCtx(Object.create(administrator))).toBe(false);
    expect(isInvestorCtx({ userId: admin.id, profile: admin, channel: "web" })).toBe(false);
    expect(isInvestorCtx(null)).toBe(false);
    expect(isInvestorCtx("ctx")).toBe(false);
    expect(Object.isFrozen(administrator)).toBe(true);
    expect(() => {
      (administrator as { userId: string }).userId = "someone-else";
    }).toThrow(TypeError);
    expect(Object.getOwnPropertySymbols({ ...administrator })).toStrictEqual([]);
  });

  it("is not exported: the module exposes the two entry points and helpers only", async () => {
    const exported = Object.keys(await import("@/lib/commands/context")).sort();
    expect(exported).toStrictEqual([
      "isAdminCtx",
      "isInvestorCtx",
      "mcpContext",
      "requestIdSequence",
      "webContext",
    ]);
  });

  it("keeps the type-level checks referenced", () => {
    expect([realSourceFits, investorIsNotAdmin, lookAlikeIsNotContext]).toHaveLength(3);
  });
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe("who may build a context", () => {
  const root = join(process.cwd(), "src");
  const users = sourceFiles(root)
    .map((path) => ({
      path: relative(process.cwd(), path).split("\\").join("/"),
      text: readFileSync(path, "utf8"),
    }))
    .filter((file) => file.path !== "src/lib/commands/context.ts");

  it("only src/lib/mcp/auth.ts uses mcpContext", () => {
    expect(
      users
        .filter((file) => /\bmcpContext\b/.test(file.text))
        .map((file) => file.path)
        .filter((path) => path !== "src/lib/mcp/auth.ts"),
    ).toStrictEqual([]);
  });

  it("only src/lib/mcp/auth.ts turns an actor into a session", () => {
    // sessionFor() takes the actor on faith and hands out branded contexts,
    // so it is as privileged as mcpContext itself.
    expect(
      users
        .filter((file) => /\bsessionFor\b/.test(file.text))
        .map((file) => file.path)
        .filter((path) => path !== "src/lib/mcp/auth.ts"),
    ).toStrictEqual([]);
  });

  it("only Server Actions, pages and route handlers use webContext", () => {
    expect(
      users
        .filter((file) => /\bwebContext\b/.test(file.text))
        .map((file) => file.path)
        .filter((path) => !/^src\/(actions|app)\//.test(path)),
    ).toStrictEqual([]);
  });

  it("no command module is a Server Action file", () => {
    expect(
      users
        .filter((file) => file.path.startsWith("src/lib/"))
        .filter((file) => /^\s*["']use server["']/m.test(file.text))
        .map((file) => file.path),
    ).toStrictEqual([]);
  });
});

describe("requestIdSequence()", () => {
  it("hands out the call's id first, then fresh linked ids", () => {
    const generate = vi.fn().mockReturnValueOnce("linked-1").mockReturnValueOnce("linked-2");
    const ids = requestIdSequence("call-1", generate);
    expect(ids.linked()).toStrictEqual([]);
    expect(ids.next()).toBe("call-1");
    expect(generate).not.toHaveBeenCalled();
    expect(ids.next()).toBe("linked-1");
    expect(ids.next()).toBe("linked-2");
    expect(ids.linked()).toStrictEqual(["linked-1", "linked-2"]);
  });

  it("generates UUIDs by default", () => {
    const ids = requestIdSequence("call-1");
    ids.next();
    expect(ids.next()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
