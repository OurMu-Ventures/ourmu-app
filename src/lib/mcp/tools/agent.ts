import "server-only";

import { legalDocuments } from "@/content/legal-documents";
import { listOwnAgentGrants, revokeOwnAgentGrant } from "@/lib/commands/agent";
import { ok } from "@/lib/commands/result";
import { getPublicEnv } from "@/lib/env";
import { defineTool } from "@/lib/mcp/tool";

import * as meta from "@/lib/mcp/tools/agent.meta";

export const agentTools = [
  defineTool(meta.partnerAgentGrantsList, {
    handler: (ctx) => listOwnAgentGrants(ctx),
  }),
  defineTool(meta.partnerAgentGrantRevoke, {
    handler: (ctx, input) => revokeOwnAgentGrant(ctx, input),
  }),
  defineTool(meta.partnerLegalDocumentsGet, {
    handler: async () => {
      const { version, documents } = legalDocuments();
      const base = getPublicEnv().NEXT_PUBLIC_APP_URL;
      return ok("The portal's legal documents.", {
        version,
        documents: documents.map((document) => ({
          slug: document.slug,
          title: document.title,
          url: new URL(document.path, base).toString(),
          sections: document.sections,
        })),
      });
    },
  }),
];
