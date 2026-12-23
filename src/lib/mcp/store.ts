import "server-only";

import { z } from "zod";

import type { CommandProfile } from "@/lib/commands/context";
import type { Json } from "@/lib/database.types";
import {
  CONFIRMATION_LIMITS,
  MCP_RETENTION_DAYS,
  TOOL_CALL_LIMITS,
  type ConfirmationLimits,
  type ToolCallLimits,
} from "@/lib/mcp/limits";
import {
  CONFIRMATION_CONSUME_STATUSES,
  CONFIRMATION_REFUSAL_CODES,
  GRANT_STATUSES,
  TOOL_CALL_OUTCOMES,
  TOOL_CALL_REFUSAL_CODES,
  type BeginToolCallResult,
  type ConsumeConfirmationResult,
  type CreateConfirmationResult,
  type GrantResolution,
  type McpCallForRequest,
  type McpCallListItem,
  type McpGrant,
  type McpGrantListItem,
  type McpPruneResult,
  type McpSettings,
  type ToolCallFinalOutcome,
  type ToolKind,
} from "@/lib/mcp/types";
import { createAdminClient } from "@/lib/supabase/admin";

// Typed access to the agent tables. They live in the private schema and are
// reached only through these service-role functions
// (supabase/migrations/20261223140000_mcp_server.sql). Every limit is enforced
// inside the database; this module only passes the numbers in.

/** A database function failed. `message` is the function's own stable text. */
export class McpStoreError extends Error {
  readonly rpc: string;
  /** SQLSTATE, for example 42501 (not allowed), 22023 (bad input), 55000 (switched off). */
  readonly code: string | null;
  constructor(rpc: string, error: { message?: string; code?: string } | null) {
    super(error?.message || "The agent store did not answer.");
    this.name = "McpStoreError";
    this.rpc = rpc;
    this.code = error?.code ?? null;
  }
}

type RpcError = { message?: string; code?: string } | null;

function unwrap<T>(
  rpc: string,
  result: { data: unknown; error: RpcError },
  schema: z.ZodType<T>,
): T {
  if (result.error) throw new McpStoreError(rpc, result.error);
  const parsed = schema.safeParse(result.data);
  if (!parsed.success) {
    throw new McpStoreError(rpc, { message: "unexpected agent store result" });
  }
  return parsed.data;
}

/** PostgREST needs every argument without a default; SQL NULL is sent as null. */
function orNull(value: string | null | undefined) {
  return (value ?? null) as unknown as string;
}

const timestamp = z.string().min(1);
const nullableTimestamp = timestamp.nullable();

// --- Settings ---------------------------------------------------------------

const settingsSchema = z
  .object({
    enabled: z.boolean(),
    updated_at: nullableTimestamp,
    updated_by: z.string().nullable(),
  })
  .transform(
    (row): McpSettings => ({
      enabled: row.enabled,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    }),
  );

/** The database kill switch. Agent access also needs MCP_ENABLED (getMcpEnv). */
export async function getMcpSettings(signal?: AbortSignal): Promise<McpSettings> {
  const result = await createAdminClient(signal).rpc("mcp_get_settings");
  return unwrap("mcp_get_settings", result, settingsSchema);
}

/** Switch agent access on or off. Needs an active administrator with two-factor. */
export async function setMcpSettings(
  input: {
    adminId: string;
    adminAal2: boolean;
    enabled: boolean;
    requestId: string;
  },
  signal?: AbortSignal,
): Promise<McpSettings> {
  const result = await createAdminClient(signal).rpc("mcp_set_settings", {
    p_admin_id: input.adminId,
    p_admin_aal2: input.adminAal2,
    p_enabled: input.enabled,
    p_request_id: input.requestId,
  });
  return unwrap("mcp_set_settings", result, settingsSchema);
}

// --- Grants -----------------------------------------------------------------

const profileSchema = z.object({
  id: z.string(),
  role: z.enum(["investor", "admin"]),
  access_status: z.string(),
  legal_name: z.string(),
  email: z.string(),
  phone: z.string().nullable(),
  date_of_birth: z.string().nullable(),
  address: z.string().nullable(),
  district: z.string().nullable(),
  country: z.string().nullable(),
  kyc_status: z.string(),
  is_test: z.boolean(),
  investment_limit_ugx: z.number().nullable(),
  onboarding_completed_at: z.string().nullable(),
});

const grantSchema = z.object({
  id: z.string(),
  client_id: z.string(),
  client_name: z.string(),
  redirect_host: z.string().nullable(),
  redirect_uri: z.string().nullable().optional(),
  approved_at: timestamp,
  mfa_verified_at: nullableTimestamp,
});

function toGrant(row: z.infer<typeof grantSchema>): McpGrant {
  return {
    id: row.id,
    clientId: row.client_id,
    clientName: row.client_name,
    redirectHost: row.redirect_host,
    ...(row.redirect_uri === undefined
      ? {}
      : { redirectUri: row.redirect_uri }),
    approvedAt: row.approved_at,
    mfaVerifiedAt: row.mfa_verified_at,
  };
}

const resolutionSchema = z
  .object({
    status: z.enum(GRANT_STATUSES),
    enabled: z.boolean(),
    profile: profileSchema.nullable(),
    grant: grantSchema
      .extend({
        revoked_at: nullableTimestamp,
        last_used_at: nullableTimestamp,
        mfa_fresh: z.boolean(),
      })
      .nullable(),
  })
  .transform(
    (row): GrantResolution => ({
      status: row.status,
      enabled: row.enabled,
      profile: row.profile as CommandProfile | null,
      grant: row.grant && {
        ...toGrant(row.grant),
        revokedAt: row.grant.revoked_at,
        lastUsedAt: row.grant.last_used_at,
        mfaFresh: row.grant.mfa_fresh,
      },
    }),
  );

/**
 * The profile and the grant for one (user, client) in one read. Never throws
 * for a missing row: check `status`. Used on every MCP request and by the
 * consent page.
 *
 * `sessionId` is the token's `session_id` claim. The MCP endpoint must pass
 * and the resource. The grant resolves as `session_ended` unless the session
 * was bound to a portal-approved authorization for that resource and grant
 * epoch. The consent page has no agent token and leaves both out.
 */
export async function resolveGrant(
  input: {
    userId: string;
    clientId: string;
    adminGrantMaxAgeDays: number;
    sessionId?: string;
    resource?: string;
  },
  signal?: AbortSignal,
): Promise<GrantResolution> {
  const result = await createAdminClient(signal).rpc("mcp_resolve_grant", {
    p_user_id: input.userId,
    p_client_id: input.clientId,
    p_admin_grant_max_age_days: input.adminGrantMaxAgeDays,
    ...(input.sessionId ? { p_session_id: input.sessionId } : {}),
    ...(input.resource ? { p_resource: input.resource } : {}),
  });
  return unwrap("mcp_resolve_grant", result, resolutionSchema);
}

/** Record the exact authorization that was approved before returning its code. */
export async function recordOAuthApproval(input: {
  authorizationId: string;
  userId: string;
  clientId: string;
  clientName: string | null;
  redirectHost: string | null;
  redirectUri: string;
  resource: string;
  explicit: boolean;
  mfaVerified: boolean;
  adminGrantMaxAgeDays: number;
  requestId: string;
}): Promise<boolean> {
  const result = await createAdminClient().rpc("mcp_record_oauth_approval", {
    p_authorization_id: input.authorizationId,
    p_user_id: input.userId,
    p_client_id: input.clientId,
    p_client_name: orNull(input.clientName),
    p_redirect_host: orNull(input.redirectHost),
    p_redirect_uri: input.redirectUri,
    p_resource: input.resource,
    p_explicit: input.explicit,
    p_mfa_verified: input.mfaVerified,
    p_admin_grant_max_age_days: input.adminGrantMaxAgeDays,
    p_request_id: input.requestId,
  });
  return unwrap("mcp_record_oauth_approval", result, z.boolean());
}

/**
 * Revoke live grants and return how many were revoked. `userId: null` means
 * every user and `clientId: null` every client. A user may revoke their own
 * grants; anything else needs an active administrator with two-factor
 * (`adminAal2`), or it throws McpStoreError 42501.
 */
export async function revokeGrants(
  input: {
    actorId: string;
    adminAal2: boolean;
    userId: string | null;
    clientId: string | null;
    reason: string | null;
    requestId: string;
  },
  signal?: AbortSignal,
): Promise<number> {
  const result = await createAdminClient(signal).rpc("mcp_revoke_grants", {
    p_actor_id: input.actorId,
    p_admin_aal2: input.adminAal2,
    p_user_id: orNull(input.userId),
    p_client_id: orNull(input.clientId),
    p_reason: orNull(input.reason),
    p_request_id: input.requestId,
  });
  return unwrap("mcp_revoke_grants", result, z.number().int().min(0));
}

const grantListSchema = z.array(
  z
    .object({
      grant_id: z.string(),
      user_id: z.string(),
      user_name: z.string(),
      user_role: z.enum(["investor", "admin"]),
      client_id: z.string(),
      client_name: z.string(),
      redirect_host: z.string().nullable(),
      approved_at: timestamp,
      mfa_verified_at: nullableTimestamp,
      revoked_at: nullableTimestamp,
      revoke_reason: z.string().nullable(),
      last_used_at: nullableTimestamp,
      calls_last_hour: z.number(),
      writes_last_hour: z.number(),
      refusals: z.number(),
      last_refused_at: nullableTimestamp,
      last_refusal_code: z.string().nullable(),
    })
    .transform(
      (row): McpGrantListItem => ({
        grantId: row.grant_id,
        userId: row.user_id,
        userName: row.user_name,
        userRole: row.user_role,
        clientId: row.client_id,
        clientName: row.client_name,
        redirectHost: row.redirect_host,
        approvedAt: row.approved_at,
        mfaVerifiedAt: row.mfa_verified_at,
        revokedAt: row.revoked_at,
        revokeReason: row.revoke_reason,
        lastUsedAt: row.last_used_at,
        callsLastHour: row.calls_last_hour,
        writesLastHour: row.writes_last_hour,
        refusals: row.refusals,
        lastRefusedAt: row.last_refused_at,
        lastRefusalCode: row.last_refusal_code,
      }),
    ),
);

/**
 * Grants with their recent use, live ones first (at most 500). Pass `userId`
 * for one user's "Connected agents"; omit it for the admin list of everyone.
 */
export async function listGrants(
  input: { userId?: string | null; includeRevoked?: boolean } = {},
  signal?: AbortSignal,
): Promise<McpGrantListItem[]> {
  const result = await createAdminClient(signal).rpc("mcp_list_grants", {
    ...(input.userId ? { p_user_id: input.userId } : {}),
    p_include_revoked: input.includeRevoked === true,
  });
  return unwrap("mcp_list_grants", result, grantListSchema);
}

// --- Tool calls -------------------------------------------------------------

const refusal = <T extends readonly [string, ...string[]]>(codes: T) =>
  z.object({
    status: z.literal("refused"),
    code: z.enum(codes),
    retry_after_seconds: z.number().nullable(),
  });

const beginSchema = z
  .discriminatedUnion("status", [
    z.object({ status: z.literal("started"), call_id: z.string() }),
    z.object({
      status: z.literal("replay"),
      call_id: z.string(),
      original: z.object({
        call_id: z.string(),
        request_id: z.string(),
        outcome: z.enum(["ok", "error"]),
        error_code: z.string().nullable(),
        result_ref: z.unknown(),
        finished_at: nullableTimestamp,
      }),
    }),
    refusal(TOOL_CALL_REFUSAL_CODES),
  ])
  .transform((row): BeginToolCallResult => {
    if (row.status === "started") {
      return { status: "started", callId: row.call_id };
    }
    if (row.status === "replay") {
      return {
        status: "replay",
        callId: row.call_id,
        original: {
          callId: row.original.call_id,
          requestId: row.original.request_id,
          outcome: row.original.outcome,
          errorCode: row.original.error_code,
          resultRef: row.original.result_ref ?? null,
          finishedAt: row.original.finished_at,
        },
      };
    }
    return {
      status: "refused",
      code: row.code,
      retryAfterSeconds: row.retry_after_seconds,
    };
  });

/**
 * Start a tool call: the grant, session and kill-switch check, every rate limit,
 * idempotency, the repeated-failure refusal and the direct email budget, in
 * one atomic step. Refusals are returned, not thrown, and leave no call row.
 *
 * - `inputHash`: 64 lower-case hex characters; required for writes.
 * - `idempotencyKey`: writes only. Pass null for the first call of a critical
 *   tool (the one that answers confirmation_required).
 * - `directEmails`: the tool's worst-case direct sends (ToolMeta.emailCount).
 */
export async function beginToolCall(
  input: {
    requestId: string;
    userId: string;
    clientId: string;
    tool: string;
    kind: ToolKind;
    inputHash: string | null;
    idempotencyKey: string | null;
    directEmails: number;
    /** The caller's Supabase Auth session; it must belong to the current approval. */
    sessionId: string;
    limits?: ToolCallLimits;
  },
  signal?: AbortSignal,
): Promise<BeginToolCallResult> {
  const result = await createAdminClient(signal).rpc("mcp_begin_tool_call", {
    p_request_id: input.requestId,
    p_user_id: input.userId,
    p_client_id: input.clientId,
    p_tool: input.tool,
    p_kind: input.kind,
    p_input_hash: orNull(input.inputHash),
    p_idempotency_key: orNull(input.idempotencyKey),
    p_direct_emails: input.directEmails,
    p_limits: input.limits ?? TOOL_CALL_LIMITS,
    p_session_id: input.sessionId,
  });
  return unwrap("mcp_begin_tool_call", result, beginSchema);
}

/**
 * Record how a started call ended. Returns false when the call was not in the
 * started state (a call finishes once).
 *
 * - `resultRef`: the safe result to return on an idempotent replay. Kept only
 *   for ok and error; never pass codes, links, tokens or tool arguments.
 * - `retryable`: for error, whether a repeat under the same idempotency key
 *   should run again instead of replaying the error.
 * - `emailsSent`: lowers the reserved direct emails to what was really sent.
 * - `linkedRequestIds`: other request ids the call handed to RPCs.
 */
export async function finishToolCall(
  input: {
    callId: string;
    userId: string;
    outcome: ToolCallFinalOutcome;
    errorCode?: string | null;
    retryable?: boolean;
    resultRef?: Json | null;
    emailsSent?: number | null;
    linkedRequestIds?: string[];
  },
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await createAdminClient(signal).rpc("mcp_finish_tool_call", {
    p_call_id: input.callId,
    p_user_id: input.userId,
    p_outcome: input.outcome,
    ...(input.errorCode ? { p_error_code: input.errorCode } : {}),
    p_retryable: input.retryable === true,
    ...(input.resultRef != null ? { p_result_ref: input.resultRef } : {}),
    ...(input.emailsSent != null ? { p_emails_sent: input.emailsSent } : {}),
    ...(input.linkedRequestIds?.length
      ? { p_linked_request_ids: input.linkedRequestIds }
      : {}),
  });
  return unwrap("mcp_finish_tool_call", result, z.boolean());
}

const callListSchema = z.array(
  z
    .object({
      call_id: z.string(),
      request_id: z.string(),
      linked_request_ids: z.array(z.string()),
      user_id: z.string(),
      user_name: z.string(),
      client_id: z.string(),
      client_name: z.string().nullable(),
      tool: z.string(),
      kind: z.enum(["read", "write"]),
      outcome: z.enum(TOOL_CALL_OUTCOMES),
      error_code: z.string().nullable(),
      direct_emails: z.number(),
      created_at: timestamp,
      finished_at: nullableTimestamp,
    })
    .transform(
      (row): McpCallListItem => ({
        callId: row.call_id,
        requestId: row.request_id,
        linkedRequestIds: row.linked_request_ids,
        userId: row.user_id,
        userName: row.user_name,
        clientId: row.client_id,
        clientName: row.client_name,
        tool: row.tool,
        kind: row.kind,
        outcome: row.outcome,
        errorCode: row.error_code,
        directEmails: row.direct_emails,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
      }),
    ),
);

/**
 * Recent tool calls, newest first (default 50, at most 200). Omit `userId` for
 * everyone. `before` pages backwards by `createdAt`. No arguments, results or
 * idempotency keys are returned.
 */
export async function recentCalls(
  input: {
    userId?: string | null;
    limit?: number;
    before?: string | null;
  } = {},
  signal?: AbortSignal,
): Promise<McpCallListItem[]> {
  const result = await createAdminClient(signal).rpc("mcp_recent_calls", {
    ...(input.userId ? { p_user_id: input.userId } : {}),
    ...(input.limit != null ? { p_limit: input.limit } : {}),
    ...(input.before ? { p_before: input.before } : {}),
  });
  return unwrap("mcp_recent_calls", result, callListSchema);
}

const callsForRequestsSchema = z.array(
  z
    .object({
      request_id: z.string(),
      call_id: z.string(),
      user_id: z.string(),
      client_id: z.string(),
      client_name: z.string().nullable(),
      tool: z.string(),
      created_at: timestamp,
    })
    .transform(
      (row): McpCallForRequest => ({
        requestId: row.request_id,
        callId: row.call_id,
        userId: row.user_id,
        clientId: row.client_id,
        clientName: row.client_name,
        tool: row.tool,
        createdAt: row.created_at,
      }),
    ),
);

/**
 * Which of these audit request ids came from an agent (at most 1,000 ids are
 * looked at). Ids that match nothing are simply absent from the answer.
 */
export async function callsForRequests(
  requestIds: string[],
  signal?: AbortSignal,
): Promise<McpCallForRequest[]> {
  if (requestIds.length === 0) return [];
  const result = await createAdminClient(signal).rpc("mcp_calls_for_requests", {
    p_request_ids: requestIds,
  });
  return unwrap("mcp_calls_for_requests", result, callsForRequestsSchema);
}

// --- Per-action codes ---------------------------------------------------------

const createConfirmationSchema = z
  .discriminatedUnion("status", [
    z.object({
      status: z.enum(["created", "reused"]),
      confirmation_id: z.string(),
      expires_at: timestamp,
      method: z.literal("email_code"),
    }),
    refusal(CONFIRMATION_REFUSAL_CODES),
  ])
  .transform((row): CreateConfirmationResult =>
    row.status === "refused"
      ? {
          status: "refused",
          code: row.code,
          retryAfterSeconds: row.retry_after_seconds,
        }
      : {
          status: row.status,
          confirmationId: row.confirmation_id,
          expiresAt: row.expires_at,
          method: row.method,
        },
  );

/**
 * First call of a critical tool. One pending confirmation per user and tool:
 * the same `inputHash` gives back the pending one (`reused`: send no email),
 * a different one replaces it. `created` has used one code email from the
 * budget: send the email, or call `discardConfirmation` if sending fails.
 *
 * `confirmationId` is a fresh UUID chosen by the caller, so the code
 * fingerprint (`codeHash`, 64 hex characters) can be bound to it. The code
 * itself never reaches the database.
 */
export async function createConfirmation(
  input: {
    confirmationId: string;
    userId: string;
    clientId: string;
    tool: string;
    inputHash: string;
    summary: string;
    codeHash: string;
    requestId: string;
    limits?: ConfirmationLimits;
  },
  signal?: AbortSignal,
): Promise<CreateConfirmationResult> {
  const result = await createAdminClient(signal).rpc("mcp_create_confirmation", {
    p_confirmation_id: input.confirmationId,
    p_user_id: input.userId,
    p_client_id: input.clientId,
    p_tool: input.tool,
    p_input_hash: input.inputHash,
    p_summary: input.summary,
    p_code_hash: input.codeHash,
    p_request_id: input.requestId,
    p_limits: input.limits ?? CONFIRMATION_LIMITS,
  });
  return unwrap("mcp_create_confirmation", result, createConfirmationSchema);
}

/**
 * The code email could not be sent: drop the pending confirmation so the next
 * first call makes a new one. `refundEmail` gives the budget unit back when
 * the provider never accepted the message. False when it was not pending.
 */
export async function discardConfirmation(
  input: { confirmationId: string; userId: string; refundEmail: boolean },
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await createAdminClient(signal).rpc("mcp_discard_confirmation", {
    p_confirmation_id: input.confirmationId,
    p_user_id: input.userId,
    p_refund_email: input.refundEmail,
  });
  return unwrap("mcp_discard_confirmation", result, z.boolean());
}

const consumeSchema = z
  .object({
    status: z.enum(CONFIRMATION_CONSUME_STATUSES),
    attempts_left: z.number().nullable(),
    retry_after_seconds: z.number().nullable(),
  })
  .transform(
    (row): ConsumeConfirmationResult => ({
      status: row.status,
      attemptsLeft: row.attempts_left,
      retryAfterSeconds: row.retry_after_seconds,
    }),
  );

/**
 * Second call of a critical tool: check the code and claim the confirmation
 * in one step. Only `consumed` allows the command to run; afterwards call
 * `releaseConfirmation` only if the command failed in a retryable way.
 * `requestId` is the tool call's request id (the audit trail links on it).
 */
export async function consumeConfirmation(
  input: {
    confirmationId: string;
    userId: string;
    clientId: string;
    tool: string;
    inputHash: string;
    codeHash: string;
    requestId: string;
    limits?: ConfirmationLimits;
  },
  signal?: AbortSignal,
): Promise<ConsumeConfirmationResult> {
  const result = await createAdminClient(signal).rpc("mcp_consume_confirmation", {
    p_confirmation_id: input.confirmationId,
    p_user_id: input.userId,
    p_client_id: input.clientId,
    p_tool: input.tool,
    p_input_hash: input.inputHash,
    p_code_hash: input.codeHash,
    p_request_id: input.requestId,
    p_limits: input.limits ?? CONFIRMATION_LIMITS,
  });
  return unwrap("mcp_consume_confirmation", result, consumeSchema);
}

/**
 * Make a claimed confirmation usable again after a retryable failure, until
 * it expires. False when nothing was released (not claimed by `requestId`,
 * expired, or a newer confirmation is pending for the tool).
 */
export async function releaseConfirmation(
  input: { confirmationId: string; userId: string; requestId: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const result = await createAdminClient(signal).rpc("mcp_release_confirmation", {
    p_confirmation_id: input.confirmationId,
    p_user_id: input.userId,
    p_request_id: input.requestId,
  });
  return unwrap("mcp_release_confirmation", result, z.boolean());
}

// --- Retention ----------------------------------------------------------------

const pruneSchema = z
  .object({
    tool_calls: z.number(),
    confirmations: z.number(),
    confirmation_failures: z.number(),
  })
  .transform(
    (row): McpPruneResult => ({
      toolCalls: row.tool_calls,
      confirmations: row.confirmations,
      confirmationFailures: row.confirmation_failures,
    }),
  );

/**
 * Delete tool calls and confirmations older than the retention period, and
 * old wrong-code counters. Called by the maintenance route as its own RPC.
 * Audit events are never pruned.
 */
export async function pruneMcp(
  retentionDays: number = MCP_RETENTION_DAYS,
  signal?: AbortSignal,
): Promise<McpPruneResult> {
  const result = await createAdminClient(signal).rpc("mcp_prune", {
    p_retention_days: retentionDays,
  });
  return unwrap("mcp_prune", result, pruneSchema);
}
