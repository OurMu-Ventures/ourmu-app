import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  calls: [] as string[],
  requireAdmin: vi.fn(),
  requireInvestor: vi.fn(),
  revokeGrants: vi.fn(),
  setMcpSettings: vi.fn(),
  oauthRevoke: vi.fn(),
  aal: "aal2" as string | null,
  revalidatePath: vi.fn(),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string) => state.revalidatePath(path),
}));
vi.mock("@/lib/auth", () => ({
  requireAdmin: () => state.requireAdmin(),
  requireInvestor: () => state.requireInvestor(),
}));
vi.mock("@/lib/db", () => ({ requestId: () => "request-1" }));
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
    revokeGrants: (...args: unknown[]) => state.revokeGrants(...args),
    setMcpSettings: (...args: unknown[]) => state.setMcpSettings(...args),
  };
});
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: {
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: state.aal ? { currentLevel: state.aal } : null,
          error: null,
        }),
      },
      oauth: {
        revokeGrant: (...args: unknown[]) => state.oauthRevoke(...args),
      },
    },
  }),
}));

import {
  adminRevokeAgentAccess,
  adminRevokeAllAgentAccess,
  revokeOwnAgentAccess,
  setAgentAccessEnabled,
} from "@/actions/agent-access";
import { McpStoreError } from "@/lib/mcp/store";
import { initialActionState } from "@/lib/validation";

const USER = "b0000000-0000-4000-8000-000000000001";
const OTHER = "b0000000-0000-4000-8000-000000000002";
const ADMIN = "a0000000-0000-4000-8000-000000000001";
const CLIENT = "c1000000-0000-4000-8000-000000000001";

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

beforeEach(() => {
  vi.clearAllMocks();
  state.calls = [];
  state.aal = "aal2";
  state.requireInvestor.mockResolvedValue({ id: USER, role: "investor" });
  state.requireAdmin.mockResolvedValue({ id: ADMIN, role: "admin" });
  state.revokeGrants.mockImplementation(async () => {
    state.calls.push("revokeGrants");
    return 1;
  });
  state.setMcpSettings.mockResolvedValue({ enabled: true });
  state.oauthRevoke.mockImplementation(async () => {
    state.calls.push("oauth.revokeGrant");
    return { data: {}, error: null };
  });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("revokeOwnAgentAccess", () => {
  it("revokes only the signed-in partner's own grant, then tells Supabase to forget it", async () => {
    // A user id smuggled into the form is ignored.
    const result = await revokeOwnAgentAccess(
      initialActionState,
      form({ clientId: CLIENT, userId: OTHER }),
    );
    expect(result).toEqual({
      ok: true,
      message: "The app is disconnected and can no longer act for you.",
    });
    expect(state.revokeGrants).toHaveBeenCalledWith({
      actorId: USER,
      adminAal2: false,
      userId: USER,
      clientId: CLIENT,
      reason: "Disconnected by the account holder",
      requestId: "request-1",
    });
    expect(state.oauthRevoke).toHaveBeenCalledWith({ clientId: CLIENT });
    expect(state.calls).toEqual(["revokeGrants", "oauth.revokeGrant"]);
    expect(state.revalidatePath).toHaveBeenCalledWith("/profile");
  });

  it("rejects a missing or malformed app id", async () => {
    for (const clientId of ["", "not-a-uuid"]) {
      expect(
        await revokeOwnAgentAccess(initialActionState, form({ clientId })),
      ).toMatchObject({ ok: false });
    }
    expect(state.revokeGrants).not.toHaveBeenCalled();
    expect(state.oauthRevoke).not.toHaveBeenCalled();
  });

  it("requires a signed-in partner", async () => {
    state.requireInvestor.mockRejectedValue(new Error("NEXT_REDIRECT:/login"));
    await expect(
      revokeOwnAgentAccess(initialActionState, form({ clientId: CLIENT })),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.revokeGrants).not.toHaveBeenCalled();
  });

  it("says so when the app was already disconnected", async () => {
    state.revokeGrants.mockResolvedValue(0);
    expect(
      await revokeOwnAgentAccess(
        initialActionState,
        form({ clientId: CLIENT }),
      ),
    ).toEqual({
      ok: true,
      message: "That app was already disconnected.",
    });
  });

  it("does not call Supabase when the portal's own grant could not be revoked", async () => {
    state.revokeGrants.mockRejectedValue(
      new McpStoreError("mcp_revoke_grants", { code: "XX000" }),
    );
    expect(
      await revokeOwnAgentAccess(
        initialActionState,
        form({ clientId: CLIENT }),
      ),
    ).toEqual({
      ok: false,
      message: "The app could not be disconnected. Try again.",
    });
    expect(state.oauthRevoke).not.toHaveBeenCalled();
  });

  it.each([
    ["answers not found", async () => ({ data: null, error: { status: 404 } })],
    [
      "answers with an error",
      async () => ({ data: null, error: { status: 500 } }),
    ],
    [
      "cannot be reached",
      async () => {
        throw new Error("network");
      },
    ],
  ])(
    "still succeeds when Supabase %s: the portal's grant is what stops the app",
    async (_l, impl) => {
      state.oauthRevoke.mockImplementation(impl);
      expect(
        await revokeOwnAgentAccess(
          initialActionState,
          form({ clientId: CLIENT }),
        ),
      ).toMatchObject({
        ok: true,
      });
    },
  );
});

describe("adminRevokeAgentAccess", () => {
  it("revokes one connection with the session's two-factor level", async () => {
    const result = await adminRevokeAgentAccess(
      initialActionState,
      form({ userId: USER, clientId: CLIENT }),
    );
    expect(result).toMatchObject({ ok: true });
    expect(state.revokeGrants).toHaveBeenCalledWith({
      actorId: ADMIN,
      adminAal2: true,
      userId: USER,
      clientId: CLIENT,
      reason: "Revoked by an administrator",
      requestId: "request-1",
    });
    // Supabase lets only the person themselves drop a consent.
    expect(state.oauthRevoke).not.toHaveBeenCalled();
    expect(state.revalidatePath).toHaveBeenCalledWith("/admin/settings");
  });

  it("also drops the Supabase consent when the administrator revokes their own", async () => {
    await adminRevokeAgentAccess(
      initialActionState,
      form({ userId: ADMIN, clientId: CLIENT }),
    );
    expect(state.oauthRevoke).toHaveBeenCalledWith({ clientId: CLIENT });
  });

  it("passes a session without two-factor on as such, and reports the refusal", async () => {
    state.aal = "aal1";
    state.revokeGrants.mockRejectedValue(
      new McpStoreError("mcp_revoke_grants", { code: "42501" }),
    );
    const result = await adminRevokeAgentAccess(
      initialActionState,
      form({ userId: USER, clientId: CLIENT }),
    );
    expect(state.revokeGrants).toHaveBeenCalledWith(
      expect.objectContaining({ adminAal2: false }),
    );
    expect(result).toEqual({
      ok: false,
      message: "Two-factor authentication is required for this action.",
    });
    expect(state.revalidatePath).not.toHaveBeenCalled();
  });

  it("needs both ids, so it can never widen into revoke all", async () => {
    const incomplete: Record<string, string>[] = [
      { userId: USER },
      { clientId: CLIENT },
      { userId: "", clientId: "" },
      { userId: "x", clientId: CLIENT },
    ];
    for (const fields of incomplete) {
      expect(
        await adminRevokeAgentAccess(initialActionState, form(fields)),
      ).toMatchObject({
        ok: false,
      });
    }
    expect(state.revokeGrants).not.toHaveBeenCalled();
  });

  it("requires an administrator", async () => {
    state.requireAdmin.mockRejectedValue(new Error("NEXT_REDIRECT:/login"));
    await expect(
      adminRevokeAgentAccess(
        initialActionState,
        form({ userId: USER, clientId: CLIENT }),
      ),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.revokeGrants).not.toHaveBeenCalled();
  });
});

describe("adminRevokeAllAgentAccess", () => {
  it.each(["", "revoke all", "REVOKE", "yes"])(
    "does nothing until the phrase is typed (%j)",
    async (confirmation) => {
      const result = await adminRevokeAllAgentAccess(
        initialActionState,
        form({ confirmation }),
      );
      expect(result).toMatchObject({
        ok: false,
        fieldErrors: { confirmation: ["Type REVOKE ALL."] },
      });
      expect(state.revokeGrants).not.toHaveBeenCalled();
    },
  );

  it("revokes every connection and says how many", async () => {
    state.revokeGrants.mockResolvedValue(3);
    const result = await adminRevokeAllAgentAccess(
      initialActionState,
      form({ confirmation: " REVOKE ALL " }),
    );
    expect(state.revokeGrants).toHaveBeenCalledWith({
      actorId: ADMIN,
      adminAal2: true,
      userId: null,
      clientId: null,
      reason: "All agent access revoked by an administrator",
      requestId: "request-1",
    });
    expect(result?.ok).toBe(true);
    expect(result?.message).toContain("3 connections revoked");
    expect(state.revalidatePath).toHaveBeenCalledWith("/admin/settings");
  });

  it("counts one connection in the singular", async () => {
    const result = await adminRevokeAllAgentAccess(
      initialActionState,
      form({ confirmation: "REVOKE ALL" }),
    );
    expect(result).toEqual({ ok: true, message: "1 connection revoked." });
  });

  it("reports a failure without claiming anything was revoked", async () => {
    state.revokeGrants.mockRejectedValue(new Error("down"));
    expect(
      await adminRevokeAllAgentAccess(
        initialActionState,
        form({ confirmation: "REVOKE ALL" }),
      ),
    ).toEqual({ ok: false, message: "Agent access could not be revoked." });
  });
});

describe("setAgentAccessEnabled", () => {
  it.each([
    ["true", true, "Agent access is on"],
    ["false", false, "Agent access is off"],
  ])("switches agent access to %s", async (value, enabled, words) => {
    const result = await setAgentAccessEnabled(
      initialActionState,
      form({ enabled: value }),
    );
    expect(state.setMcpSettings).toHaveBeenCalledWith({
      adminId: ADMIN,
      adminAal2: true,
      enabled,
      requestId: "request-1",
    });
    expect(result?.ok).toBe(true);
    expect(result?.message).toContain(words);
    expect(state.revalidatePath).toHaveBeenCalledWith("/admin/settings");
  });

  it.each(["", "on", "1", "TRUE"])("rejects %j", async (value) => {
    expect(
      await setAgentAccessEnabled(initialActionState, form({ enabled: value })),
    ).toEqual({
      ok: false,
      message: "Choose on or off.",
    });
    expect(state.setMcpSettings).not.toHaveBeenCalled();
  });

  it("reports the two-factor refusal from the database", async () => {
    state.aal = null;
    state.setMcpSettings.mockRejectedValue(
      new McpStoreError("mcp_set_settings", { code: "42501" }),
    );
    expect(
      await setAgentAccessEnabled(
        initialActionState,
        form({ enabled: "false" }),
      ),
    ).toEqual({
      ok: false,
      message: "Two-factor authentication is required for this action.",
    });
    expect(state.setMcpSettings).toHaveBeenCalledWith(
      expect.objectContaining({ adminAal2: false }),
    );
  });

  it("requires an administrator", async () => {
    state.requireAdmin.mockRejectedValue(new Error("NEXT_REDIRECT:/login"));
    await expect(
      setAgentAccessEnabled(initialActionState, form({ enabled: "true" })),
    ).rejects.toThrow("NEXT_REDIRECT");
    expect(state.setMcpSettings).not.toHaveBeenCalled();
  });
});
