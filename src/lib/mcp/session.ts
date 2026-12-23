import type { McpActor, ToolCtx, ToolRole } from "@/lib/mcp/types";

// The hand-over between the MCP auth module and the tool wrapper. Pure: type
// imports only. src/lib/mcp/auth.ts builds a session after it verified the
// bearer token, the active profile and the live grant; the tool wrapper asks
// it for a branded context once per tool call.

/** What the tool wrapper knows about one call when it asks for a context. */
export type McpCallInput = {
  /** True only when this call consumed its per-action code. */
  confirmationConsumed: boolean;
  /** `requestIdSequence(callRequestId).next`, made by the tool wrapper. */
  newRequestId: () => string;
  /**
   * Stops the context's database calls when it fires. Pass the request's
   * signal for reads only. A command that changes data must get none: a
   * dropped connection would otherwise stop it between two of its writes.
   */
  signal?: AbortSignal;
};

export type McpSession = {
  /** The verified caller. */
  actor: McpActor;
  /**
   * The branded context for one tool call. "partner" gives an investor
   * context (administrators are partners too); "admin" gives an administrator
   * context and throws for anyone else.
   */
  contextFor<R extends ToolRole>(role: R, call: McpCallInput): ToolCtx<R>;
  /**
   * The request's abort signal, if any. For the wrapper's own reads; a
   * context gets a signal only through `contextFor`'s `call.signal`.
   */
  signal?: AbortSignal;
};
