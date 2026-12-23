import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import { callsForRequests } from "@/lib/mcp/store";
import type { McpCallForRequest } from "@/lib/mcp/types";

// Reads behind Admin → Audit events, shared by the page and the MCP tools.

/** How many of the newest events the page lists. */
export const AUDIT_PAGE_LIMIT = 250;

/**
 * The newest audit events, as the page lists them. Never `metadata`: the
 * page does not show it.
 */
export function listRecentAuditEvents(db: Pick<CommandDb, "from">) {
  return db
    .from("audit_events")
    .select("id,actor_id,action,entity_type,entity_id,request_id,created_at")
    .order("created_at", { ascending: false })
    .limit(AUDIT_PAGE_LIMIT);
}

/**
 * Which of these events were made by an AI agent: an agent call and the
 * audit rows it caused share a request id. The marker is extra information,
 * so a failure to read it gives no markers rather than an error.
 */
export async function agentCallsForEvents(events: { request_id: string }[]) {
  const agentCalls = new Map<string, McpCallForRequest>();
  if (events.length) {
    try {
      const requestIds = [...new Set(events.map((item) => item.request_id))];
      for (const call of await callsForRequests(requestIds)) {
        agentCalls.set(call.requestId, call);
      }
    } catch {
      // No markers.
    }
  }
  return agentCalls;
}
