import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({
  rpc: vi.fn(),
  createAdminClient: vi.fn(),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: (...args: unknown[]) => state.createAdminClient(...args),
}));

import { CONFIRMATION_LIMITS, TOOL_CALL_LIMITS } from "@/lib/mcp/limits";
import {
  McpStoreError,
  beginToolCall,
  callsForRequests,
  consumeConfirmation,
  createConfirmation,
  discardConfirmation,
  finishToolCall,
  getMcpSettings,
  listGrants,
  pruneMcp,
  recentCalls,
  releaseConfirmation,
  resolveGrant,
  revokeGrants,
  setMcpSettings,
  recordOAuthApproval,
} from "@/lib/mcp/store";

const USER = "b0000000-0000-4000-8000-000000000001";
const CLIENT = "c1000000-0000-4000-8000-000000000001";
const REQUEST = "d1000000-0000-4000-8000-000000000001";
const CALL = "e1000000-0000-4000-8000-000000000001";
const HASH = "a".repeat(64);
const RESOURCE = "https://portal.example.test/api/mcp";
const REDIRECT = "https://claude.ai/callback";
const AUTHORIZATION = "authorization-fixture";
const NOW = "2026-12-23T10:00:00+00:00";

function answer(data: unknown) {
  state.rpc.mockResolvedValueOnce({ data, error: null });
}

beforeEach(() => {
  state.rpc.mockReset();
  state.createAdminClient.mockReset();
  state.createAdminClient.mockImplementation(() => ({ rpc: state.rpc }));
});

describe("settings", () => {
  it("reads the kill switch", async () => {
    answer({ enabled: false, updated_at: null, updated_by: null });
    expect(await getMcpSettings()).toStrictEqual({
      enabled: false,
      updatedAt: null,
      updatedBy: null,
    });
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_get_settings");
  });

  it("changes the kill switch and passes the abort signal on", async () => {
    const controller = new AbortController();
    answer({ enabled: true, updated_at: NOW, updated_by: USER });
    expect(
      await setMcpSettings(
        { adminId: USER, adminAal2: true, enabled: true, requestId: REQUEST },
        controller.signal,
      ),
    ).toStrictEqual({ enabled: true, updatedAt: NOW, updatedBy: USER });
    expect(state.createAdminClient).toHaveBeenCalledExactlyOnceWith(controller.signal);
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_set_settings", {
      p_admin_id: USER,
      p_admin_aal2: true,
      p_enabled: true,
      p_request_id: REQUEST,
    });
  });
});

const profileRow = {
  id: USER,
  role: "investor",
  access_status: "active",
  legal_name: "Test Partner",
  email: "partner@example.test",
  phone: null,
  date_of_birth: null,
  address: null,
  district: null,
  country: null,
  kyc_status: "approved",
  is_test: false,
  investment_limit_ugx: null,
  onboarding_completed_at: NOW,
};
const grantRow = {
  id: "f1000000-0000-4000-8000-000000000001",
  client_id: CLIENT,
  client_name: "Test Client",
  redirect_host: "claude.ai",
  approved_at: NOW,
  mfa_verified_at: null,
};

describe("grants", () => {
  it("resolves a live grant with its profile", async () => {
    answer({
      status: "ok",
      enabled: true,
      profile: profileRow,
      grant: { ...grantRow, revoked_at: null, last_used_at: NOW, mfa_fresh: false },
    });
    expect(
      await resolveGrant({ userId: USER, clientId: CLIENT, adminGrantMaxAgeDays: 30 }),
    ).toStrictEqual({
      status: "ok",
      enabled: true,
      profile: profileRow,
      grant: {
        id: grantRow.id,
        clientId: CLIENT,
        clientName: "Test Client",
        redirectHost: "claude.ai",
        approvedAt: NOW,
        mfaVerifiedAt: null,
        revokedAt: null,
        lastUsedAt: NOW,
        mfaFresh: false,
      },
    });
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_resolve_grant", {
      p_user_id: USER,
      p_client_id: CLIENT,
      p_admin_grant_max_age_days: 30,
    });
  });

  it("sends the token's session when the caller has one, so stale sessions are refused", async () => {
    const SESSION = "5e000000-0000-4000-8000-000000000001";
    answer({
      status: "session_ended",
      enabled: true,
      profile: profileRow,
      grant: {
        ...grantRow,
        revoked_at: null,
        last_used_at: null,
        mfa_fresh: false,
      },
    });
    const resolution = await resolveGrant({
      userId: USER,
      clientId: CLIENT,
      adminGrantMaxAgeDays: 30,
      sessionId: SESSION,
      resource: RESOURCE,
    });
    expect(resolution.status).toBe("session_ended");
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_resolve_grant", {
      p_user_id: USER,
      p_client_id: CLIENT,
      p_admin_grant_max_age_days: 30,
      p_session_id: SESSION,
      p_resource: RESOURCE,
    });
  });

  it("resolves a missing grant without throwing", async () => {
    answer({
      status: "no_grant",
      enabled: true,
      profile: profileRow,
      grant: null,
    });
    const resolution = await resolveGrant({
      userId: USER,
      clientId: CLIENT,
      adminGrantMaxAgeDays: 30,
    });
    expect(resolution.status).toBe("no_grant");
    expect(resolution.grant).toBeNull();
  });

  it("records an approval, sending SQL NULL for what is unknown", async () => {
    answer(true);
    expect(
      await recordOAuthApproval({
        authorizationId: AUTHORIZATION,
        userId: USER,
        clientId: CLIENT,
        clientName: null,
        redirectHost: null,
        redirectUri: REDIRECT,
        resource: RESOURCE,
        explicit: true,
        mfaVerified: false,
        adminGrantMaxAgeDays: 30,
        requestId: REQUEST,
      }),
    ).toBe(true);
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith(
      "mcp_record_oauth_approval",
      {
        p_authorization_id: AUTHORIZATION,
        p_user_id: USER,
        p_client_id: CLIENT,
        p_client_name: null,
        p_redirect_host: null,
        p_redirect_uri: REDIRECT,
        p_resource: RESOURCE,
        p_explicit: true,
        p_mfa_verified: false,
        p_admin_grant_max_age_days: 30,
        p_request_id: REQUEST,
      },
    );
  });

  it("revokes, with NULL meaning every user or every client", async () => {
    answer(3);
    expect(
      await revokeGrants({
        actorId: USER,
        adminAal2: true,
        userId: null,
        clientId: null,
        reason: null,
        requestId: REQUEST,
      }),
    ).toBe(3);
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_revoke_grants", {
      p_actor_id: USER,
      p_admin_aal2: true,
      p_user_id: null,
      p_client_id: null,
      p_reason: null,
      p_request_id: REQUEST,
    });
  });

  it("lists grants for everyone or for one user", async () => {
    answer([
      {
        grant_id: grantRow.id,
        user_id: USER,
        user_name: "Test Partner",
        user_role: "investor",
        client_id: CLIENT,
        client_name: "Test Client",
        redirect_host: null,
        approved_at: NOW,
        mfa_verified_at: null,
        revoked_at: null,
        revoke_reason: null,
        last_used_at: null,
        calls_last_hour: 4,
        writes_last_hour: 1,
        refusals: 2,
        last_refused_at: NOW,
        last_refusal_code: "rate_limited_calls",
      },
    ]);
    expect(await listGrants()).toStrictEqual([
      {
        grantId: grantRow.id,
        userId: USER,
        userName: "Test Partner",
        userRole: "investor",
        clientId: CLIENT,
        clientName: "Test Client",
        redirectHost: null,
        approvedAt: NOW,
        mfaVerifiedAt: null,
        revokedAt: null,
        revokeReason: null,
        lastUsedAt: null,
        callsLastHour: 4,
        writesLastHour: 1,
        refusals: 2,
        lastRefusedAt: NOW,
        lastRefusalCode: "rate_limited_calls",
      },
    ]);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_list_grants", {
      p_include_revoked: false,
    });
    answer([]);
    expect(await listGrants({ userId: USER, includeRevoked: true })).toStrictEqual([]);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_list_grants", {
      p_user_id: USER,
      p_include_revoked: true,
    });
  });
});

describe("tool calls", () => {
  const begin = {
    requestId: REQUEST,
    userId: USER,
    clientId: CLIENT,
    sessionId: "5e000000-0000-4000-8000-000000000001",
    tool: "partner_portfolio_get",
    kind: "read" as const,
    inputHash: null,
    idempotencyKey: null,
    directEmails: 0,
  };

  it("starts a call with the production limits by default", async () => {
    answer({ status: "started", call_id: CALL });
    expect(await beginToolCall(begin)).toStrictEqual({ status: "started", callId: CALL });
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_begin_tool_call", {
      p_request_id: REQUEST,
      p_user_id: USER,
      p_client_id: CLIENT,
      p_tool: "partner_portfolio_get",
      p_kind: "read",
      p_input_hash: null,
      p_idempotency_key: null,
      p_direct_emails: 0,
      p_limits: TOOL_CALL_LIMITS,
      p_session_id: "5e000000-0000-4000-8000-000000000001",
    });
  });

  it("passes a write's hash, key, emails and custom limits", async () => {
    const custom = { ...TOOL_CALL_LIMITS, calls_per_hour: 2 };
    answer({ status: "started", call_id: CALL });
    await beginToolCall({
      ...begin,
      kind: "write",
      inputHash: HASH,
      idempotencyKey: "key-12345",
      directEmails: 2,
      limits: custom,
    });
    expect(state.rpc.mock.calls[0][1]).toMatchObject({
      p_kind: "write",
      p_input_hash: HASH,
      p_idempotency_key: "key-12345",
      p_direct_emails: 2,
      p_limits: custom,
    });
  });

  it("returns a replay of the first outcome", async () => {
    answer({
      status: "replay",
      call_id: CALL,
      original: {
        call_id: "e1000000-0000-4000-8000-000000000002",
        request_id: REQUEST,
        outcome: "ok",
        error_code: null,
        result_ref: { message: "Saved." },
        finished_at: NOW,
      },
    });
    expect(await beginToolCall(begin)).toStrictEqual({
      status: "replay",
      callId: CALL,
      original: {
        callId: "e1000000-0000-4000-8000-000000000002",
        requestId: REQUEST,
        outcome: "ok",
        errorCode: null,
        resultRef: { message: "Saved." },
        finishedAt: NOW,
      },
    });
  });

  it("returns a refusal instead of throwing", async () => {
    answer({ status: "refused", code: "rate_limited_calls", retry_after_seconds: 1200 });
    expect(await beginToolCall(begin)).toStrictEqual({
      status: "refused",
      code: "rate_limited_calls",
      retryAfterSeconds: 1200,
    });
    answer({ status: "refused", code: "agent_access_off", retry_after_seconds: null });
    expect(await beginToolCall(begin)).toStrictEqual({
      status: "refused",
      code: "agent_access_off",
      retryAfterSeconds: null,
    });
  });

  it("finishes a call, sending only what was given", async () => {
    answer(true);
    expect(await finishToolCall({ callId: CALL, userId: USER, outcome: "ok" })).toBe(true);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_finish_tool_call", {
      p_call_id: CALL,
      p_user_id: USER,
      p_outcome: "ok",
      p_retryable: false,
    });
    answer(false);
    expect(
      await finishToolCall({
        callId: CALL,
        userId: USER,
        outcome: "error",
        errorCode: "unavailable",
        retryable: true,
        resultRef: { message: "Try again." },
        emailsSent: 0,
        linkedRequestIds: [REQUEST],
      }),
    ).toBe(false);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_finish_tool_call", {
      p_call_id: CALL,
      p_user_id: USER,
      p_outcome: "error",
      p_error_code: "unavailable",
      p_retryable: true,
      p_result_ref: { message: "Try again." },
      p_emails_sent: 0,
      p_linked_request_ids: [REQUEST],
    });
  });

  it("lists recent calls", async () => {
    answer([
      {
        call_id: CALL,
        request_id: REQUEST,
        linked_request_ids: [],
        user_id: USER,
        user_name: "Test Partner",
        client_id: CLIENT,
        client_name: null,
        tool: "partner_portfolio_get",
        kind: "read",
        outcome: "ok",
        error_code: null,
        direct_emails: 0,
        created_at: NOW,
        finished_at: NOW,
      },
    ]);
    expect(await recentCalls()).toStrictEqual([
      {
        callId: CALL,
        requestId: REQUEST,
        linkedRequestIds: [],
        userId: USER,
        userName: "Test Partner",
        clientId: CLIENT,
        clientName: null,
        tool: "partner_portfolio_get",
        kind: "read",
        outcome: "ok",
        errorCode: null,
        directEmails: 0,
        createdAt: NOW,
        finishedAt: NOW,
      },
    ]);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_recent_calls", {});
    answer([]);
    await recentCalls({ userId: USER, limit: 20, before: NOW });
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_recent_calls", {
      p_user_id: USER,
      p_limit: 20,
      p_before: NOW,
    });
  });

  it("looks up which audit request ids came from an agent", async () => {
    expect(await callsForRequests([])).toStrictEqual([]);
    expect(state.rpc).not.toHaveBeenCalled();
    answer([
      {
        request_id: REQUEST,
        call_id: CALL,
        user_id: USER,
        client_id: CLIENT,
        client_name: "Test Client",
        tool: "partner_terms_accept",
        created_at: NOW,
      },
    ]);
    expect(await callsForRequests([REQUEST])).toStrictEqual([
      {
        requestId: REQUEST,
        callId: CALL,
        userId: USER,
        clientId: CLIENT,
        clientName: "Test Client",
        tool: "partner_terms_accept",
        createdAt: NOW,
      },
    ]);
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_calls_for_requests", {
      p_request_ids: [REQUEST],
    });
  });
});

describe("per-action codes", () => {
  const confirmationId = "cf000000-0000-4000-8000-000000000001";

  it("creates a confirmation", async () => {
    answer({
      status: "created",
      confirmation_id: confirmationId,
      expires_at: NOW,
      method: "email_code",
    });
    expect(
      await createConfirmation({
        confirmationId,
        userId: USER,
        clientId: CLIENT,
        tool: "partner_terms_accept",
        inputHash: HASH,
        summary: "Accept the agreement.",
        codeHash: HASH,
        requestId: REQUEST,
      }),
    ).toStrictEqual({
      status: "created",
      confirmationId,
      expiresAt: NOW,
      method: "email_code",
    });
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_create_confirmation", {
      p_confirmation_id: confirmationId,
      p_user_id: USER,
      p_client_id: CLIENT,
      p_tool: "partner_terms_accept",
      p_input_hash: HASH,
      p_summary: "Accept the agreement.",
      p_code_hash: HASH,
      p_request_id: REQUEST,
      p_limits: CONFIRMATION_LIMITS,
    });
  });

  it("returns a refused confirmation", async () => {
    answer({ status: "refused", code: "confirmation_locked", retry_after_seconds: 900 });
    expect(
      await createConfirmation({
        confirmationId,
        userId: USER,
        clientId: CLIENT,
        tool: "partner_terms_accept",
        inputHash: HASH,
        summary: "Accept the agreement.",
        codeHash: HASH,
        requestId: REQUEST,
      }),
    ).toStrictEqual({
      status: "refused",
      code: "confirmation_locked",
      retryAfterSeconds: 900,
    });
  });

  it("discards, consumes and releases", async () => {
    answer(true);
    expect(
      await discardConfirmation({ confirmationId, userId: USER, refundEmail: true }),
    ).toBe(true);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_discard_confirmation", {
      p_confirmation_id: confirmationId,
      p_user_id: USER,
      p_refund_email: true,
    });

    answer({ status: "wrong_code", attempts_left: 4, retry_after_seconds: null });
    expect(
      await consumeConfirmation({
        confirmationId,
        userId: USER,
        clientId: CLIENT,
        tool: "partner_terms_accept",
        inputHash: HASH,
        codeHash: HASH,
        requestId: REQUEST,
      }),
    ).toStrictEqual({ status: "wrong_code", attemptsLeft: 4, retryAfterSeconds: null });
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_consume_confirmation", {
      p_confirmation_id: confirmationId,
      p_user_id: USER,
      p_client_id: CLIENT,
      p_tool: "partner_terms_accept",
      p_input_hash: HASH,
      p_code_hash: HASH,
      p_request_id: REQUEST,
      p_limits: CONFIRMATION_LIMITS,
    });

    answer(false);
    expect(
      await releaseConfirmation({ confirmationId, userId: USER, requestId: REQUEST }),
    ).toBe(false);
    expect(state.rpc).toHaveBeenLastCalledWith("mcp_release_confirmation", {
      p_confirmation_id: confirmationId,
      p_user_id: USER,
      p_request_id: REQUEST,
    });
  });
});

describe("retention", () => {
  it("prunes with the default retention", async () => {
    answer({ tool_calls: 5, confirmations: 2, confirmation_failures: 1 });
    expect(await pruneMcp()).toStrictEqual({
      toolCalls: 5,
      confirmations: 2,
      confirmationFailures: 1,
    });
    expect(state.rpc).toHaveBeenCalledExactlyOnceWith("mcp_prune", {
      p_retention_days: 90,
    });
  });
});

describe("failures", () => {
  it("throws McpStoreError with the function's message and SQLSTATE", async () => {
    state.rpc.mockResolvedValueOnce({
      data: null,
      error: { message: "agent access is switched off", code: "55000" },
    });
    const error = await recordOAuthApproval({
      authorizationId: AUTHORIZATION,
      userId: USER,
      clientId: CLIENT,
      clientName: "Test Client",
      redirectHost: "claude.ai",
      redirectUri: REDIRECT,
      resource: RESOURCE,
      explicit: true,
      mfaVerified: false,
      adminGrantMaxAgeDays: 30,
      requestId: REQUEST,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(McpStoreError);
    expect(error).toMatchObject({
      name: "McpStoreError",
      rpc: "mcp_record_oauth_approval",
      code: "55000",
      message: "agent access is switched off",
    });
  });

  it("throws when the answer has an unexpected shape", async () => {
    answer({ status: "started" });
    await expect(
      beginToolCall({
        requestId: REQUEST,
        userId: USER,
        clientId: CLIENT,
        sessionId: "5e000000-0000-4000-8000-000000000001",
        tool: "partner_portfolio_get",
        kind: "read",
        inputHash: null,
        idempotencyKey: null,
        directEmails: 0,
      }),
    ).rejects.toMatchObject({
      rpc: "mcp_begin_tool_call",
      code: null,
      message: "unexpected agent store result",
    });
    answer({ status: "refused", code: "made_up_code", retry_after_seconds: null });
    await expect(getMcpSettings()).rejects.toBeInstanceOf(McpStoreError);
  });

  it("has a plain message when the database gives none", () => {
    expect(new McpStoreError("mcp_prune", null).message).toBe(
      "The agent store did not answer.",
    );
  });
});
