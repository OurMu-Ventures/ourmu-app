import type { InvestorCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { listGrants, revokeGrants } from "@/lib/mcp/store";

import type { RevokeAgentGrantInput } from "@/lib/commands/agent.input";

export { revokeAgentGrantInput } from "@/lib/commands/agent.input";

// A person's own connected AI agents: what "Connected agents" on the profile
// page lists and removes. Only ever the caller's own grants.

export type ConnectedAgent = {
  client_id: string;
  name: string;
  redirect_host: string | null;
  approved_at: string;
  last_used_at: string | null;
  /** The agent making this call. */
  current: boolean;
};

/** The caller's live agent connections. */
export async function listOwnAgentGrants(
  ctx: InvestorCtx,
): Promise<CommandResult<{ agents: ConnectedAgent[] }>> {
  const grants = await listGrants({ userId: ctx.userId }, ctx.signal);
  const agents = grants
    .filter((grant) => grant.userId === ctx.userId && !grant.revokedAt)
    .map((grant) => ({
      client_id: grant.clientId,
      name: grant.clientName,
      redirect_host: grant.redirectHost,
      approved_at: grant.approvedAt,
      last_used_at: grant.lastUsedAt,
      current: grant.clientId === ctx.clientId,
    }));
  return ok(
    agents.length === 1
      ? "1 connected agent."
      : `${agents.length} connected agents.`,
    { agents },
  );
}

/**
 * Ends one of the caller's own agent connections at once. The agent's token
 * stops working here immediately; connecting it again needs a fresh approval
 * in the portal.
 */
export async function revokeOwnAgentGrant(
  ctx: InvestorCtx,
  input: RevokeAgentGrantInput,
): Promise<CommandResult<{ clientId: string; current: boolean }>> {
  const revoked = await revokeGrants(
    {
      actorId: ctx.userId,
      adminAal2: false,
      userId: ctx.userId,
      clientId: input.clientId,
      reason:
        ctx.channel === "mcp"
          ? "Removed by the account holder through an agent."
          : "Removed by the account holder.",
      requestId: ctx.newRequestId(),
    },
    ctx.signal,
  );
  if (!revoked)
    return fail(
      "agent_not_connected",
      "That agent is not connected to this account, or its access was already removed.",
    );
  const current = input.clientId === ctx.clientId;
  return ok(
    current
      ? "This agent's access has been removed. Its next call will be refused until the account holder approves it again."
      : "The agent's access has been removed. It needs a new approval to connect again.",
    { clientId: input.clientId, current },
  );
}
