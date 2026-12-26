import { z } from "zod";

import { adminPayoutDestinationInput } from "@/lib/commands/admin-payout.input";
import {
  maturityChoiceInput,
  maturityConfirmInput,
  maturityFulfillmentInput,
  maturityProcessingInput,
  maturityReopenInput,
} from "@/lib/commands/maturity.input";
import { pageInput } from "@/lib/mcp/pagination";
import { withTypedConfirmation } from "@/lib/mcp/tools/shared";
import { defineToolMeta } from "@/lib/mcp/types";

// Tools for matured investments: the partner's choice and its confirmation,
// and the administrator's maturity queue, payout destinations and
// fulfillment (src/actions/maturity.ts, src/actions/admin-payout.ts and
// Admin → Maturity instructions). The two standing-terms write tools of the
// same action file are in admin-money.meta.ts. What a partner reads before
// choosing is in partner_get_investment (partner-investing), and the standing
// terms are in partner_get_profile (onboarding-profile). Pure data: no server
// imports. Handlers are in maturity.ts.

export const partnerSubmitMaturityChoice = defineToolMeta({
  name: "partner_submit_maturity_choice",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Record or revise a maturity choice",
  description:
    "Records what happens to a matured investment: withdraw, reinvest, or part of each. Read partner_get_investment first for the expected and target values. A choice that reinvests signs the cycle's agreement in the account holder's name; reinvest_all activates at once and is final.",
  inputSchema: maturityChoiceInput,
});

export const partnerConfirmMaturityAmounts = defineToolMeta({
  name: "partner_confirm_maturity_amounts",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Confirm revised maturity amounts",
  description:
    "Accepts the revised payout and reinvestment amounts our team proposed after the actual return was recorded, so the instruction can be completed. Read them first with partner_get_investment (maturity.instruction.amounts_to_confirm).",
  inputSchema: maturityConfirmInput,
});

export const adminListMaturityInstructions = defineToolMeta({
  name: "admin_list_maturity_instructions",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List maturity instructions",
  description:
    "Lists partners' maturity choices as Admin → Maturity instructions does: pending withdrawals or reinvestments (oldest first) or history. Each has amounts, status, holds, a masked payout destination and available_actions.",
  inputSchema: z.object({
    ...pageInput,
    tab: z
      .enum(["withdrawals", "reinvestments", "history"])
      .optional()
      .describe("The view. Default withdrawals."),
  }),
});

export const adminPreviewMaturityFulfillment = defineToolMeta({
  name: "admin_preview_maturity_fulfillment",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Review one maturity instruction before fulfilling it",
  description:
    "Returns one maturity instruction and, when it can be fulfilled, the payout and reinvestment amounts, whether fulfilling will propose revised amounts to the partner or complete, and the intent and actualRoiUgx to pass to admin_fulfill_maturity_instruction.",
  inputSchema: z.object({
    instructionId: z.uuid().describe("The maturity instruction."),
    actualRoiUgx: z
      .string()
      .trim()
      .regex(/^\d+(?:\.\d{1,8})?$/)
      .optional()
      .describe(
        "Only for a legacy per-investment settlement cycle: the actual return in UGX to preview.",
      ),
  }),
});

export const adminRevealPayoutDestination = defineToolMeta({
  name: "admin_reveal_payout_destination",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Reveal a payout account number",
  description:
    "Decrypts the full account or wallet number of one maturity instruction's payout destination, to send and verify the transfer. Audited each time. Not available for investments reported paid.",
  inputSchema: z.object({
    instructionId: z.uuid().describe("The maturity instruction."),
  }),
});

export const adminSaveMaturityPayoutDestination = defineToolMeta({
  name: "admin_save_maturity_payout_destination",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Save a verified payout destination for a partner",
  description:
    "Saves a payout destination verified with the partner outside the portal on a requested maturity instruction that pays out and has none (available_actions has save_payout_destination). Pays nothing.",
  inputSchema: adminPayoutDestinationInput,
});

export const adminBeginMaturityProcessing = defineToolMeta({
  name: "admin_begin_maturity_processing",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Begin processing a maturity instruction",
  description:
    "Moves a requested maturity instruction to processing, needed before fulfillment. The partner can no longer revise the choice. Cannot be undone, except by reopening a held instruction.",
  inputSchema: maturityProcessingInput,
  destructive: true,
});

export const adminFulfillMaturityInstruction = defineToolMeta({
  name: "admin_fulfill_maturity_instruction",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Fulfill a maturity instruction",
  description:
    "Completes a processing instruction (records the payout, creates the reinvested placement) or, with intent propose, sends revised amounts to the partner. Take intent and actualRoiUgx from admin_preview_maturity_fulfillment. Sends no money; completion cannot be undone.",
  inputSchema: withTypedConfirmation(maturityFulfillmentInput),
  destructive: true,
});

export const adminReopenMaturityInstruction = defineToolMeta({
  name: "admin_reopen_maturity_instruction",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Reopen a held maturity instruction",
  description:
    "Returns a held instruction (processing, needs resolution) to the partner with notes, so they can revise the choice and accept the agreement again. The partner is emailed through the job queue.",
  inputSchema: maturityReopenInput,
});

export const maturityToolMeta = [
  partnerSubmitMaturityChoice,
  partnerConfirmMaturityAmounts,
  adminListMaturityInstructions,
  adminPreviewMaturityFulfillment,
  adminRevealPayoutDestination,
  adminSaveMaturityPayoutDestination,
  adminBeginMaturityProcessing,
  adminFulfillMaturityInstruction,
  adminReopenMaturityInstruction,
];
