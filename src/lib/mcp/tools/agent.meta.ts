import { z } from "zod";

import { revokeAgentGrantInput } from "@/lib/commands/agent.input";
import { defineToolMeta } from "@/lib/mcp/types";

// Tools about agent access itself, and the legal texts an agent acting for a
// partner should be able to read. Pure data: no server imports.

export const partnerAgentGrantsList = defineToolMeta({
  name: "partner_agent_grants_list",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List connected agents",
  description:
    "Lists the AI agents connected to the caller's own account: name, client_id, when approved and last used, and which one is making this call.",
  inputSchema: z.object({}),
});

export const partnerAgentGrantRevoke = defineToolMeta({
  name: "partner_agent_grant_revoke",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Remove a connected agent",
  description:
    "Ends one connected agent's access to the caller's own account at once. Removing the agent making this call ends its own access. Connecting again needs a new approval in the portal.",
  inputSchema: revokeAgentGrantInput,
  destructive: true,
  idempotent: true,
});

export const partnerLegalDocumentsGet = defineToolMeta({
  name: "partner_legal_documents_get",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read the legal documents",
  description:
    "Returns the portal's privacy policy, portal terms and investment risk disclosure as text, with their version. Read these before accepting an agreement for the account holder.",
  inputSchema: z.object({}),
});

export const agentToolMeta = [
  partnerAgentGrantsList,
  partnerAgentGrantRevoke,
  partnerLegalDocumentsGet,
];
