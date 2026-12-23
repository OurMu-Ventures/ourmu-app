import { z } from "zod";

import type {
  AdminCtx,
  CommandProfile,
  InvestorCtx,
} from "@/lib/commands/context";
import type { Json } from "@/lib/database.types";
import type { CommandResult } from "@/lib/commands/result";
import {
  MCP_CONFIRMATION_CODE_DIGITS,
  MCP_TOOL_DESCRIPTION_MAX_LENGTH,
  MCP_TOOL_EMAILS_MAX,
  MCP_TOOL_NAME_MAX_LENGTH,
} from "@/lib/mcp/limits";

// Shapes shared by the MCP server's modules. Pure: zod and type imports only,
// so tool metadata, the parity guard and tests can load this without pulling
// in any server code.

// ---------------------------------------------------------------------------
// Tool metadata (pure data) and tool definitions (metadata + handler)
// ---------------------------------------------------------------------------

/** Who a tool is for. A partner's agent sees partner tools; an administrator's sees both. */
export type ToolRole = "partner" | "admin";

/**
 * read: changes nothing. write: everything else, including tools that send
 * email (their emails are declared in `emailCount`, not as a third kind).
 */
export type ToolKind = "read" | "write";

/**
 * Everything about a tool except what it does. Lives in pure-data modules with
 * no server imports; handlers are attached elsewhere (ToolDefinition).
 */
export type ToolMeta = {
  /** `partner_*` or `admin_*`, lower snake case, at most 64 characters. */
  name: string;
  role: ToolRole;
  kind: ToolKind;
  /**
   * The tool can ask for a per-action emailed code. A ToolDefinition may
   * narrow this per call with `isCritical`.
   */
  critical: boolean;
  /**
   * Worst-case number of emails one call sends directly (outside the job
   * queue), not counting the confirmation code. 0 for reads and for tools
   * whose email goes through the queue.
   */
  emailCount: number;
  /** Short human title. */
  title: string;
  /** Plain-language description for the agent, at most 300 characters. */
  description: string;
  /**
   * The command's own zod input schema (the same object the Server Action
   * parses FormData into). The tool wrapper adds `idempotency_key` to write
   * tools and `confirmation` to critical ones; do not declare them here.
   */
  inputSchema: z.ZodObject;
  /** MCP annotation: the tool may destroy or irreversibly change data. */
  destructive?: boolean;
  /** MCP annotation: calling it twice with the same arguments changes nothing more. */
  idempotent?: boolean;
};

const TOOL_NAME = /^(partner|admin)_[a-z0-9]+(_[a-z0-9]+)*$/;

/** Problems with a tool's metadata, in plain words. Empty when it is valid. */
export function toolMetaProblems(meta: ToolMeta): string[] {
  const problems: string[] = [];
  if (!TOOL_NAME.test(meta.name) || meta.name.length > MCP_TOOL_NAME_MAX_LENGTH) {
    problems.push(
      `name must be partner_* or admin_* in lower snake case, at most ${MCP_TOOL_NAME_MAX_LENGTH} characters`,
    );
  } else if (!meta.name.startsWith(`${meta.role}_`)) {
    problems.push(`name must start with ${meta.role}_`);
  }
  if (!meta.title.trim()) problems.push("title is required");
  if (!meta.description.trim()) problems.push("description is required");
  if (meta.description.length > MCP_TOOL_DESCRIPTION_MAX_LENGTH) {
    problems.push(
      `description is longer than ${MCP_TOOL_DESCRIPTION_MAX_LENGTH} characters`,
    );
  }
  if (
    !Number.isInteger(meta.emailCount) ||
    meta.emailCount < 0 ||
    meta.emailCount > MCP_TOOL_EMAILS_MAX
  ) {
    problems.push(`emailCount must be a whole number from 0 to ${MCP_TOOL_EMAILS_MAX}`);
  }
  if (meta.kind === "read") {
    if (meta.critical) problems.push("a read tool cannot be critical");
    if (meta.emailCount > 0) problems.push("a read tool cannot send email");
    if (meta.destructive) problems.push("a read tool cannot be destructive");
  }
  for (const reserved of [IDEMPOTENCY_KEY_FIELD, CONFIRMATION_FIELD]) {
    if (reserved in meta.inputSchema.shape) {
      problems.push(`inputSchema must not declare ${reserved}`);
    }
  }
  return problems;
}

/** Checks the metadata and returns it unchanged, for use where metadata is declared. */
export function defineToolMeta<const M extends ToolMeta>(meta: M): M {
  const problems = toolMetaProblems(meta);
  if (problems.length) {
    throw new Error(`Tool ${meta.name}: ${problems.join("; ")}.`);
  }
  return meta;
}

/** The MCP annotations a tool is registered with. */
export function toolAnnotations(meta: ToolMeta) {
  return {
    readOnlyHint: meta.kind === "read",
    destructiveHint: meta.kind === "write" && meta.destructive === true,
    idempotentHint: meta.kind === "read" || meta.idempotent === true,
    openWorldHint: false,
  };
}

/** The context a tool's handler receives, by the tool's role. */
export type ToolCtx<R extends ToolRole = ToolRole> = R extends "admin"
  ? AdminCtx
  : InvestorCtx;

/** What the wrapper tells a handler about the call in progress. */
export type ToolCall = {
  /** The call's request id: the first id `ctx.newRequestId()` returns. */
  requestId: string;
  tool: string;
  /** True when this call consumed a per-action code. */
  confirmed: boolean;
  /** Database precondition captured by the preview whose code was consumed. */
  confirmedState?: Json;
  /**
   * Records a request id that did not come from `ctx.newRequestId()` against
   * this call, so audit rows written under it are attributed to the agent.
   * For a command whose database function takes the caller's own request id
   * (for example the deposit allocation). Call it once the command succeeded.
   * Ignores anything that is not a UUID.
   */
  linkRequestId(requestId: string): void;
};

/** What a critical tool shows the human before they give the code. */
export type ConfirmationPreview = {
  /** Exactly what will change (old to new), in plain language. Goes into the email. */
  summary: string;
  /**
   * The state the summary was built from (agreement version and hash, current
   * bank instructions hash, import batch state). Part of the input hash, so a
   * change between the two calls needs a new code.
   */
  revision: string;
  /** Optional state to check again inside the transaction that writes. */
  expectedState?: Json;
};

/** A tool: its metadata plus the handler that calls a command or query. */
export type ToolDefinition<
  R extends ToolRole = ToolRole,
  Input extends Record<string, unknown> = Record<string, unknown>,
  Output = unknown,
> = {
  meta: ToolMeta & { role: R };
  /** Calls one command or query. Authorization already happened: `ctx` is the proof. */
  handler(
    ctx: ToolCtx<R>,
    input: Input,
    call: ToolCall,
  ): Promise<CommandResult<Output>>;
  /**
   * Critical tools only: whether this call needs a code. Absent means every
   * call does. (A maturity choice needs one only when it reinvests.)
   */
  isCritical?(input: Input): boolean;
  /**
   * Critical tools only: validate the input, do the pre-reads the page shows
   * and describe the change. No promise that the action will succeed.
   */
  preview?(
    ctx: ToolCtx<R>,
    input: Input,
  ): Promise<CommandResult<ConfirmationPreview>>;
};

// ---------------------------------------------------------------------------
// Arguments the wrapper adds to tools
// ---------------------------------------------------------------------------

export const IDEMPOTENCY_KEY_FIELD = "idempotency_key";
export const CONFIRMATION_FIELD = "confirmation";

/** Optional on every write tool. A repeat with the same key returns the first outcome. */
export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(200)
  .regex(/^[A-Za-z0-9._:-]+$/);

/** Second call of a critical tool: the id from the first answer and the emailed code. */
export const confirmationInputSchema = z.object({
  id: z.uuid(),
  code: z.string().regex(new RegExp(`^[0-9]{${MCP_CONFIRMATION_CODE_DIGITS}}$`)),
});
export type ConfirmationInput = z.infer<typeof confirmationInputSchema>;

// ---------------------------------------------------------------------------
// Tool results (the JSON an agent receives, also sent as structuredContent)
// ---------------------------------------------------------------------------

/** A file or page the agent may fetch, sent as an MCP resource_link. */
export type ToolLink = { uri: string; name: string; mimeType?: string };

export type ToolOkResult<T = unknown> = {
  status: "ok";
  message: string;
  data: T;
  /** Follow-up effects that already happened (for example agent access ended). */
  effects?: string[];
  links?: ToolLink[];
  /** True when this is the stored outcome of an earlier call with the same idempotency key. */
  replayed?: true;
};

export type ToolErrorResult = {
  status: "error";
  /** Stable code: a command's failure code or one of McpErrorCode. */
  code: string;
  message: string;
  field_errors?: Record<string, string[]>;
  /** Support reference to quote to an administrator. */
  reference?: string;
  /** Wait at least this long before trying again. */
  retry_after_seconds?: number;
  replayed?: true;
};

/** First answer of a critical tool: nothing has changed yet. */
export type ToolConfirmationRequiredResult = {
  status: "confirmation_required";
  confirmation_id: string;
  method: ConfirmationMethod;
  /** Exactly what will change. The same text is in the email. */
  summary: string;
  expires_at: string;
  message: string;
};

export type ToolResult<T = unknown> =
  | ToolOkResult<T>
  | ToolErrorResult
  | ToolConfirmationRequiredResult;

/** Error codes raised by the MCP layer itself (commands add their own). */
export const MCP_ERROR_CODES = [
  "rate_limited",
  "email_budget_exhausted",
  "repeated_failure",
  "idempotency_conflict",
  "idempotency_in_progress",
  "idempotency_unknown",
  "agent_access_off",
  "grant_missing",
  "mfa_stale",
  "confirmation_invalid",
  "confirmation_expired",
  "confirmation_locked",
  "confirmation_input_changed",
  "confirmation_unavailable",
  "confirmation_summary_too_long",
  "result_too_large",
  "internal_error",
] as const;
export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

// ---------------------------------------------------------------------------
// The authenticated caller
// ---------------------------------------------------------------------------

/**
 * Who is calling /api/mcp, after the bearer token, the active profile and the
 * live grant were verified. Built per request by src/lib/mcp/auth.ts.
 */
export type McpActor = {
  userId: string;
  /** From the profiles table, never from the token. */
  role: "investor" | "admin";
  profile: CommandProfile;
  /** The OAuth client (`client_id` claim). */
  clientId: string;
  /** The name the client registered with. Untrusted text. */
  clientName: string;
  grantId: string;
  /** The token's `session_id` claim. */
  sessionId: string;
  /** The grant was approved with two-factor within MCP_ADMIN_GRANT_MAX_AGE_DAYS. */
  mfa: boolean;
  /** `mcp/<client name> <client User-Agent>`, for agreement-acceptance evidence. */
  userAgent: string;
  /** Bytea text of the request IP fingerprint, as the RPCs take it. */
  ipFingerprint: string;
};

// ---------------------------------------------------------------------------
// Results of the database functions (see src/lib/mcp/store.ts)
// ---------------------------------------------------------------------------

export type ConfirmationMethod = "email_code";

export const GRANT_STATUSES = [
  "ok",
  "disabled",
  "no_profile",
  "inactive",
  "no_grant",
  "revoked",
  "session_ended",
] as const;
/**
 * ok: live grant for an active account, agent access on. disabled: the
 * database kill switch is off. no_profile / inactive: no usable account.
 * no_grant: never approved. revoked: approved once, revoked since.
 * session_ended: the grant is live, but the token's Supabase Auth session is
 * gone or began before the current approval (a token from before a
 * revocation); only asked for when a session id is given.
 */
export type GrantStatus = (typeof GRANT_STATUSES)[number];

export type McpGrant = {
  id: string;
  clientId: string;
  clientName: string;
  redirectHost: string | null;
  redirectUri?: string | null;
  approvedAt: string;
  mfaVerifiedAt: string | null;
};

export type ResolvedGrant = McpGrant & {
  revokedAt: string | null;
  lastUsedAt: string | null;
  /** Not revoked, and approved with two-factor within the allowed age. */
  mfaFresh: boolean;
};

export type GrantResolution = {
  status: GrantStatus;
  /** The database kill switch. */
  enabled: boolean;
  profile: CommandProfile | null;
  grant: ResolvedGrant | null;
};

export type McpSettings = {
  enabled: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
};

export type McpGrantListItem = {
  grantId: string;
  userId: string;
  userName: string;
  userRole: "investor" | "admin";
  clientId: string;
  clientName: string;
  redirectHost: string | null;
  approvedAt: string;
  mfaVerifiedAt: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  lastUsedAt: string | null;
  callsLastHour: number;
  writesLastHour: number;
  /** Calls refused by a limit since the grant was created. */
  refusals: number;
  lastRefusedAt: string | null;
  lastRefusalCode: string | null;
};

export const TOOL_CALL_OUTCOMES = [
  "started",
  "ok",
  "error",
  "confirmation_required",
  "confirmation_rejected",
  "replayed",
] as const;
export type ToolCallOutcome = (typeof TOOL_CALL_OUTCOMES)[number];
/** The outcomes a call can be finished with. */
export type ToolCallFinalOutcome = Exclude<ToolCallOutcome, "started" | "replayed">;

export const TOOL_CALL_REFUSAL_CODES = [
  "agent_access_off",
  "grant_missing",
  "rate_limited_calls",
  "rate_limited_writes",
  "idempotency_conflict",
  "idempotency_in_progress",
  "idempotency_unknown",
  "repeated_failure",
  "email_budget_user_day",
  "email_budget_day",
  "email_budget_month",
] as const;
export type ToolCallRefusalCode = (typeof TOOL_CALL_REFUSAL_CODES)[number];

export type BeginToolCallResult =
  | { status: "started"; callId: string }
  | {
      /** The first outcome of the same (user, tool, idempotency key). Do not act again. */
      status: "replay";
      callId: string;
      original: {
        callId: string;
        requestId: string;
        outcome: "ok" | "error";
        errorCode: string | null;
        resultRef: unknown;
        finishedAt: string | null;
      };
    }
  | {
      status: "refused";
      code: ToolCallRefusalCode;
      retryAfterSeconds: number | null;
    };

export type McpCallListItem = {
  callId: string;
  requestId: string;
  linkedRequestIds: string[];
  userId: string;
  userName: string;
  clientId: string;
  clientName: string | null;
  tool: string;
  kind: ToolKind;
  outcome: ToolCallOutcome;
  errorCode: string | null;
  directEmails: number;
  createdAt: string;
  finishedAt: string | null;
};

export type McpCallForRequest = {
  /** The audit request id that was asked about. */
  requestId: string;
  callId: string;
  userId: string;
  clientId: string;
  clientName: string | null;
  tool: string;
  createdAt: string;
};

export const CONFIRMATION_REFUSAL_CODES = [
  "agent_access_off",
  "grant_missing",
  "confirmation_locked",
  "code_budget_user_day",
  "code_budget_day",
  "code_budget_month",
] as const;
export type ConfirmationRefusalCode = (typeof CONFIRMATION_REFUSAL_CODES)[number];

export type CreateConfirmationResult =
  | {
      /** created: email the code. reused: the code was emailed before; send nothing. */
      status: "created" | "reused";
      confirmationId: string;
      expiresAt: string;
      method: ConfirmationMethod;
    }
  | {
      status: "refused";
      code: ConfirmationRefusalCode;
      retryAfterSeconds: number | null;
    };

export const CONFIRMATION_CONSUME_STATUSES = [
  "consumed",
  "wrong_code",
  "exhausted",
  "locked",
  "input_changed",
  "expired",
  "used",
  "superseded",
  "not_found",
] as const;
export type ConfirmationConsumeStatus =
  (typeof CONFIRMATION_CONSUME_STATUSES)[number];

export type ConsumeConfirmationResult = {
  status: ConfirmationConsumeStatus;
  attemptsLeft: number | null;
  retryAfterSeconds: number | null;
};

export type McpPruneResult = {
  toolCalls: number;
  confirmations: number;
  confirmationFailures: number;
};
