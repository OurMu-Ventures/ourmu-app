import { MCP_CALLS_PER_HOUR, MCP_WRITES_PER_HOUR } from "@/lib/mcp/limits";
import type { McpGrantListItem } from "@/lib/mcp/types";

// "Who is near a limit" for the administrators' Agent access panel. Pure.

/** From this share of an hourly limit a connection counts as near it. */
export const NEAR_LIMIT_SHARE = 0.8;
/** A refusal this recent is still worth an administrator's attention. */
export const RECENT_REFUSAL_HOURS = 24;

export type GrantLimitStatus = {
  /** Calls or writes in the last hour are at 80% of the limit or more. */
  nearLimit: boolean;
  /** A limit refused a call in the last 24 hours. */
  refusedRecently: boolean;
};

export function grantLimitStatus(
  grant: Pick<
    McpGrantListItem,
    "callsLastHour" | "writesLastHour" | "lastRefusedAt"
  >,
  now: number = Date.now(),
): GrantLimitStatus {
  const refusedAt = grant.lastRefusedAt ? Date.parse(grant.lastRefusedAt) : NaN;
  return {
    nearLimit:
      grant.callsLastHour >= MCP_CALLS_PER_HOUR * NEAR_LIMIT_SHARE ||
      grant.writesLastHour >= MCP_WRITES_PER_HOUR * NEAR_LIMIT_SHARE,
    refusedRecently:
      Number.isFinite(refusedAt) &&
      now - refusedAt <= RECENT_REFUSAL_HOURS * 60 * 60 * 1000,
  };
}

/** Plain words for a limit's refusal code, for the panel. */
export function refusalLabel(code: string | null): string {
  switch (code) {
    case "rate_limited_calls":
      return "Too many calls in an hour";
    case "rate_limited_writes":
      return "Too many changes in an hour";
    case "repeated_failure":
      return "The same failing change, repeated";
    case "email_budget_user_day":
    case "email_budget_day":
    case "email_budget_month":
      return "Email allowance used up";
    case "code_budget_user_day":
    case "code_budget_day":
    case "code_budget_month":
      return "Confirmation-code allowance used up";
    case "confirmation_locked":
      return "Too many wrong confirmation codes";
    case "idempotency_conflict":
    case "idempotency_in_progress":
    case "idempotency_unknown":
      return "A repeated request could not be matched";
    case "agent_access_off":
      return "Agent access was off";
    case "grant_missing":
      return "The app was not approved";
    default:
      return code ?? "";
  }
}
