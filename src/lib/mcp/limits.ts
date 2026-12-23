// Limits for agent access. Pure constants: the database enforces them, but the
// numbers live here and are passed to the RPCs on every call, so they can be
// tuned without a migration. A missing or malformed limit makes the RPC refuse
// the call rather than run unlimited.
//
// supabase/tests/mcp_server.test.sql repeats the two RPC objects below
// (tests/unit/mcp-limits.test.ts keeps them in step).

// --- Calls ----------------------------------------------------------------

/** All tool calls per user in a rolling hour (reads, writes and replays). */
export const MCP_CALLS_PER_HOUR = 300;
/** Write calls per user in a rolling hour. Step-1 calls of critical tools count. */
export const MCP_WRITES_PER_HOUR = 60;
/** The same write (tool and arguments) failing this often is refused. */
export const MCP_REPEATED_FAILURE_THRESHOLD = 3;
/** Window for counting those failures, and how long the refusal lasts. */
export const MCP_REPEATED_FAILURE_WINDOW_SECONDS = 600;
/** A repeated (user, tool, idempotency key) returns the first outcome for this long. */
export const MCP_IDEMPOTENCY_WINDOW_SECONDS = 24 * 60 * 60;
/**
 * How long an unfinished call with the same idempotency key counts as still
 * running. Longer than the route's maximum duration.
 */
export const MCP_IN_PROGRESS_SECONDS = 90;

// --- Email ----------------------------------------------------------------
// Resend Free allows 100 emails a day and 3,000 a month. The job queue already
// reserves 80 a day and 2,400 in 31 days (src/lib/email/quota.ts). What agents
// may send directly comes out of the rest, and must leave room for sign-in
// links. Budgets count emails, not calls: each tool declares its worst case.
// Days are UTC calendar days and "month" is a rolling 31 days, as in the queue.

/** Direct emails all agents together may trigger in a day (codes excluded). */
export const MCP_DIRECT_EMAILS_PER_DAY = 8;
/** Direct emails one user's agents may trigger in a day. */
export const MCP_DIRECT_EMAILS_PER_USER_PER_DAY = 4;
/** Direct emails all agents together may trigger in 31 days. */
export const MCP_DIRECT_EMAILS_PER_MONTH = 160;
/** Confirmation-code emails across all agents in a day (their own reserve). */
export const MCP_CODE_EMAILS_PER_DAY = 6;
/** Confirmation-code emails for one user in a day. */
export const MCP_CODE_EMAILS_PER_USER_PER_DAY = 3;
/** Confirmation-code emails across all agents in 31 days. */
export const MCP_CODE_EMAILS_PER_MONTH = 120;

// --- Per-action codes -----------------------------------------------------

/** Digits in an emailed confirmation code. */
export const MCP_CONFIRMATION_CODE_DIGITS = 8;
/** How long a pending confirmation lasts. */
export const MCP_CONFIRMATION_TTL_SECONDS = 600;
/**
 * Longest summary a confirmation can carry (the database column's own check).
 * A longer one is refused before a code is created.
 */
export const MCP_CONFIRMATION_SUMMARY_MAX_CHARS = 4000;
/** Attempts on one confirmation (right or wrong). */
export const MCP_CONFIRMATION_MAX_ATTEMPTS = 5;
/** Wrong codes per user in a rolling hour before critical tools lock. */
export const MCP_CODE_FAILURES_PER_HOUR = 5;
/** Wrong codes per user in a rolling 24 hours before critical tools lock. */
export const MCP_CODE_FAILURES_PER_DAY = 10;

// --- RPC arguments ----------------------------------------------------------

/** `p_limits` for mcp_begin_tool_call. Keys are the names the SQL reads. */
export const TOOL_CALL_LIMITS = {
  calls_per_hour: MCP_CALLS_PER_HOUR,
  writes_per_hour: MCP_WRITES_PER_HOUR,
  failure_threshold: MCP_REPEATED_FAILURE_THRESHOLD,
  failure_window_seconds: MCP_REPEATED_FAILURE_WINDOW_SECONDS,
  idempotency_window_seconds: MCP_IDEMPOTENCY_WINDOW_SECONDS,
  in_progress_seconds: MCP_IN_PROGRESS_SECONDS,
  direct_emails_per_user_per_day: MCP_DIRECT_EMAILS_PER_USER_PER_DAY,
  direct_emails_per_day: MCP_DIRECT_EMAILS_PER_DAY,
  direct_emails_per_month: MCP_DIRECT_EMAILS_PER_MONTH,
} as const;
export type ToolCallLimits = Record<keyof typeof TOOL_CALL_LIMITS, number>;

/** `p_limits` for mcp_create_confirmation and mcp_consume_confirmation. */
export const CONFIRMATION_LIMITS = {
  confirmation_ttl_seconds: MCP_CONFIRMATION_TTL_SECONDS,
  confirmation_max_attempts: MCP_CONFIRMATION_MAX_ATTEMPTS,
  code_failures_per_hour: MCP_CODE_FAILURES_PER_HOUR,
  code_failures_per_day: MCP_CODE_FAILURES_PER_DAY,
  code_emails_per_user_per_day: MCP_CODE_EMAILS_PER_USER_PER_DAY,
  code_emails_per_day: MCP_CODE_EMAILS_PER_DAY,
  code_emails_per_month: MCP_CODE_EMAILS_PER_MONTH,
} as const;
export type ConfirmationLimits = Record<keyof typeof CONFIRMATION_LIMITS, number>;

// --- Trail ------------------------------------------------------------------

/** Tool calls and confirmations are pruned after this many days (minimum 35). */
export const MCP_RETENTION_DAYS = 90;
/** Largest result kept for idempotent replay; a larger one is not stored. */
export const MCP_RESULT_REF_MAX_BYTES = 32_768;
/** Other request ids one call may link to. */
export const MCP_LINKED_REQUEST_IDS_MAX = 20;
/** Most direct emails one tool may declare. */
export const MCP_TOOL_EMAILS_MAX = 50;

// --- Transport and tools ----------------------------------------------------

/** `maxDuration` of /api/mcp, in seconds. */
export const MCP_ROUTE_MAX_DURATION_SECONDS = 60;
/** Longest bearer token accepted (a Supabase OAuth access token is about 950 characters). */
export const MCP_BEARER_MAX_LENGTH = 4096;
/** Tool names: partner_* or admin_*, at most this long. */
export const MCP_TOOL_NAME_MAX_LENGTH = 64;
/** Tool descriptions are at most this long. */
export const MCP_TOOL_DESCRIPTION_MAX_LENGTH = 300;
/** tools/list may not exceed these sizes. */
export const MCP_TOOLS_LIST_MAX_BYTES = { partner: 60_000, admin: 120_000 } as const;
/** Read tools return at most this many rows per page. */
export const MCP_READ_PAGE_MAX = 100;
/** A result longer than this is an error asking for a narrower query, never truncated. */
export const MCP_RESULT_MAX_CHARS = 100_000;
/** Signed download links handed to an agent last this long. */
export const MCP_SIGNED_URL_SECONDS = 300;
/** Largest deposit slip accepted inline (base64 decoded); the bucket's own limit. */
export const MCP_DEPOSIT_SLIP_INLINE_MAX_BYTES = 2 * 1024 * 1024;

// --- Consent ----------------------------------------------------------------

/** Default for MCP_ADMIN_GRANT_MAX_AGE_DAYS: how long an administrator's approval counts as two-factor. */
export const MCP_ADMIN_GRANT_MAX_AGE_DAYS_DEFAULT = 30;
/** Default for MCP_TRUSTED_REDIRECT_HOSTS. */
export const MCP_TRUSTED_REDIRECT_HOSTS_DEFAULT = [
  "claude.ai",
  "claude.com",
  "chatgpt.com",
  "localhost",
  "127.0.0.1",
] as const;
