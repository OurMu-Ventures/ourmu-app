import { z } from "zod";

// Input schemas for the commands in src/lib/commands/agent.ts. Pure, so tool
// metadata can import them without loading server code.

/** One of the caller's own connected agents. */
export const revokeAgentGrantInput = z.object({
  clientId: z
    .uuid()
    .describe("client_id of the connected agent, from the list of connected agents."),
});
export type RevokeAgentGrantInput = z.infer<typeof revokeAgentGrantInput>;
