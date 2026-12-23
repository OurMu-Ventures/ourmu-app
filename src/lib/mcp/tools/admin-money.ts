import "server-only";

import { completeDepositAllocation } from "@/lib/bank-deposits";
import { allocateBankDeposit } from "@/lib/commands/bank-deposits";
import {
  acceptStandingTerms,
  revokeStandingTerms,
} from "@/lib/commands/maturity";
import { fail, ok } from "@/lib/commands/result";
import { defineTool } from "@/lib/mcp/tool";
import { getPublishedAgreementVersion } from "@/lib/queries/agreements";

import { adminLedgerTools } from "@/lib/mcp/tools/admin-money.ledger";
import * as meta from "@/lib/mcp/tools/admin-money.meta";
import { fromTypedConfirmation } from "@/lib/mcp/tools/shared";

export const adminMoneyTools = [
  defineTool(meta.adminAllocateBankDeposit, {
    handler: async (ctx, input, call) => {
      // The same cross-field checks the form parser makes.
      const { allocations, ...fields } = fromTypedConfirmation(input);
      const complete = completeDepositAllocation(fields, allocations);
      if (!complete.ok) return fail("invalid_input", complete.message);
      const result = await allocateBankDeposit(ctx, complete.input);
      // The database function writes its audit rows under the request id the
      // review step gave out, not under this call's own. Record it against
      // the call, so those rows are shown as made by the agent.
      if (result.ok && !result.data.replayed)
        call.linkRequestId(complete.input.requestId);
      return result;
    },
  }),

  defineTool(meta.partnerAcceptStandingTerms, {
    // The summary names the exact terms. The revision carries their content
    // hash, so a code issued for one text cannot sign another.
    preview: async (ctx, input) => {
      const version = await getPublishedAgreementVersion(
        ctx.db,
        input.agreementVersionId,
      );
      if (!version)
        return fail(
          "standing_terms_unavailable",
          "Those terms are not available to accept. Choose an approved, published agreement version.",
        );
      return ok("Preview.", {
        summary: `Sign a standing authorization in ${ctx.profile.legal_name}'s name: unanswered maturities will be reinvested in full, automatically, under the agreement "${version.title}" (version ${version.version}, content hash ${version.content_hash}). It stays in force until revoked.`,
        revision: `${version.id}:${version.content_hash}`,
      });
    },
    handler: (ctx, input) => acceptStandingTerms(ctx, input),
  }),

  defineTool(meta.partnerRevokeStandingTerms, {
    handler: (ctx) => revokeStandingTerms(ctx),
  }),

  // Activations, deposits, the register, partners, offline reinvestment,
  // cycle returns and reports: handlers in admin-money.ledger.ts.
  ...adminLedgerTools,
];
