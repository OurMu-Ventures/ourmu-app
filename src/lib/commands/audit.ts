import type { InvestorCtx } from "@/lib/commands/context";

// Pure: no server imports.

/** What `audit()` in "@/lib/db" takes. */
type AuditEvent = {
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  requestId: string;
  metadata?: Record<string, string | number | boolean | null>;
};

/**
 * Marks an audit event written by a command as made by an agent. On the web
 * the event is returned untouched (same object), so the GUI's audit rows are
 * exactly what they were; over MCP `channel` and `client_id` are added.
 */
export function withChannel(ctx: InvestorCtx, event: AuditEvent): AuditEvent {
  if (ctx.channel !== "mcp") return event;
  return {
    ...event,
    metadata: { ...event.metadata, channel: "mcp", client_id: ctx.clientId },
  };
}
