import { z } from "zod";

import {
  depositSlipInput,
  depositSlipsInput,
  reserveDepositSlipInput,
  uploadDepositSlipInput,
} from "@/lib/commands/deposit-slips.input";
import {
  investmentAccountInput,
  moveInvestmentInput,
} from "@/lib/commands/investment-accounts.input";
import {
  agreementDocumentInput,
  cancelInvestmentInput,
  expireInvestmentInput,
  renameInvestmentInput,
  reserveInvestmentInput,
} from "@/lib/commands/investments.input";
import {
  issueReceiptInput,
  receiptDocumentInput,
} from "@/lib/commands/receipts.input";
import { pageInput } from "@/lib/mcp/pagination";
import { withTypedConfirmation } from "@/lib/mcp/tools/shared";
import { defineToolMeta } from "@/lib/mcp/types";
import { activationSchema } from "@/lib/validation";

// Partner tools for the portfolio, investments, investment accounts, deposit
// slips, receipts, agreements and newsletters (and the administrator tools
// that live in the same action files). Pure data: no server imports.
// Handlers are in partner-investing.ts.

export const partnerListInvestmentAccounts = defineToolMeta({
  name: "partner_list_investment_accounts",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List my investment accounts",
  description:
    "Lists the caller's own investment accounts, oldest first: id, name, whether it is the Main Account, and when it was archived (null while open).",
  inputSchema: z.object({}),
});

export const partnerSaveInvestmentAccount = defineToolMeta({
  name: "partner_save_investment_account",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Open, rename or archive an investment account",
  description:
    "Opens a new investment account (empty accountId), renames one, or archives one (archive true, with its current name). The Main Account cannot be archived, nor can an account with outstanding investments.",
  inputSchema: investmentAccountInput,
});

export const partnerRenameInvestment = defineToolMeta({
  name: "partner_rename_investment",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Name one of my investments",
  description:
    "Sets the caller's own display name for one of their investments, or clears it with an empty alias. Changes nothing else about the investment.",
  inputSchema: renameInvestmentInput,
  idempotent: true,
});

const accountFilter = z
  .uuid()
  .optional()
  .describe("One of the caller's own investment accounts. Leave out for all accounts.");

// --- Portfolio and investment records ---------------------------------------

export const partnerGetPortfolio = defineToolMeta({
  name: "partner_get_portfolio",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read my portfolio overview",
  description:
    "The caller's overview for one account or all: principal and projected value of reserved and active investments, counts, the cycle open now, and whether they may invest. Amounts in Uganda shillings.",
  inputSchema: z.object({ accountId: accountFilter }),
});

export const partnerListInvestments = defineToolMeta({
  name: "partner_list_investments",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List my investments",
  description:
    "Lists the caller's own investments, newest first: status, principal, return and payout figures, maturity date. Cancelled reservations are never listed.",
  inputSchema: z.object({
    ...pageInput,
    accountId: accountFilter,
    includePast: z
      .boolean()
      .optional()
      .describe("false hides finished investments (paid, reinvested, expired)."),
  }),
});

export const partnerGetInvestment = defineToolMeta({
  name: "partner_get_investment",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read one of my investments",
  description:
    "One of the caller's own investments in full: amounts and returns, account and moves, agreement and receipt status, the actions open now, and for a matured one the recorded maturity choice and payout destinations.",
  inputSchema: z.object({
    investmentId: z.uuid().describe("One of the caller's own investments."),
  }),
});

export const partnerGetInvestmentOpportunity = defineToolMeta({
  name: "partner_get_investment_opportunity",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read the current investment opportunity",
  description:
    "What is needed to reserve an investment now: the open cycle, its agreement version, the caller's minimum and limit, their open accounts, the receiving bank details, or the reason they cannot invest yet.",
  inputSchema: z.object({ accountId: accountFilter }),
});

export const partnerGetParticipationAgreement = defineToolMeta({
  name: "partner_get_participation_agreement",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read a participation agreement",
  description:
    "The full text of a published agreement version, as the account holder reviews it before accepting. With cycleId that cycle's projected return rate is filled in.",
  inputSchema: z.object({
    agreementVersionId: z
      .uuid()
      .describe("From partner_get_investment_opportunity."),
    cycleId: z
      .uuid()
      .optional()
      .describe("A cycle that uses this agreement version."),
  }),
});

export const partnerReserveInvestment = defineToolMeta({
  name: "partner_reserve_investment",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Reserve an investment and accept its agreement",
  description:
    "Reserves a new investment in the open cycle and accepts that cycle's agreement in the account holder's name. Every successful call is a separate reservation. Read partner_get_investment_opportunity and the agreement text first.",
  inputSchema: reserveInvestmentInput,
});

export const partnerCancelReservation = defineToolMeta({
  name: "partner_cancel_reservation",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Cancel a pending reservation",
  description:
    "Cancels one of the caller's own pending reservations. Cannot be undone. Do not cancel after money was transferred; contact OURMU instead.",
  inputSchema: cancelInvestmentInput,
  destructive: true,
});

export const partnerMoveInvestment = defineToolMeta({
  name: "partner_move_investment",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Move an investment to another account",
  description:
    "Moves one reserved or active investment to another of the caller's own open accounts. Amount, returns and maturity are unchanged. Only while moving between accounts is switched on.",
  inputSchema: moveInvestmentInput,
  idempotent: true,
});

// --- Documents ----------------------------------------------------------------

export const partnerGetAgreementDocument = defineToolMeta({
  name: "partner_get_agreement_document",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Get my investment agreement PDF",
  description:
    "A download link, valid for five minutes, to the final agreement PDF of one of the caller's own investments. The PDF exists once the investment is activated.",
  inputSchema: agreementDocumentInput,
});

export const partnerGetReceiptDocument = defineToolMeta({
  name: "partner_get_receipt_document",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Get my receipt PDF",
  description:
    "A download link, valid for five minutes, to an existing receipt PDF of one of the caller's own investments. If it is missing, use partner_issue_receipt.",
  inputSchema: receiptDocumentInput,
});

export const partnerIssueReceipt = defineToolMeta({
  name: "partner_issue_receipt",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Issue and download my receipt",
  description:
    "Returns a five-minute download link to the receipt of one of the caller's own investments; for an active investment without one it first issues the receipt and creates the PDF.",
  inputSchema: issueReceiptInput,
  idempotent: true,
});

// --- Deposit slips --------------------------------------------------------------

export const partnerListDepositSlips = defineToolMeta({
  name: "partner_list_deposit_slips",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List the deposit slips on my reservation",
  description:
    "Lists the deposit slips (optional photos or PDFs of the bank transfer) on one of the caller's own pending reservations, and whether uploads are switched on.",
  inputSchema: depositSlipsInput,
});

export const partnerViewDepositSlip = defineToolMeta({
  name: "partner_view_deposit_slip",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Open one of my deposit slips",
  description:
    "A link, valid for five minutes, to one deposit slip attached to one of the caller's own pending reservations.",
  inputSchema: depositSlipInput,
});

export const partnerUploadDepositSlip = defineToolMeta({
  name: "partner_upload_deposit_slip",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Attach a deposit slip",
  description:
    "Attaches a photo or unencrypted PDF of the bank transfer, up to 2 MiB, to one of the caller's own pending reservations. At most three per reservation. Optional: activation does not depend on it.",
  inputSchema: uploadDepositSlipInput,
});

export const partnerReserveDepositSlipUpload = defineToolMeta({
  name: "partner_reserve_deposit_slip_upload",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Get an upload URL for a deposit slip",
  description:
    "For a file that cannot be sent inline: returns a one-time URL. PUT the file there with its Content-Type, then call partner_finalize_deposit_slip within 15 minutes.",
  inputSchema: reserveDepositSlipInput,
});

export const partnerFinalizeDepositSlip = defineToolMeta({
  name: "partner_finalize_deposit_slip",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Check and attach an uploaded deposit slip",
  description:
    "Checks a stored file and attaches it to the reservation. A file that fails is discarded. If it could not be checked just now, call again with the same slip.",
  inputSchema: depositSlipInput,
});

export const partnerRemoveDepositSlip = defineToolMeta({
  name: "partner_remove_deposit_slip",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Remove a deposit slip",
  description:
    "Removes one deposit slip, or an unused upload place, from one of the caller's own pending reservations.",
  inputSchema: depositSlipInput,
  destructive: true,
  idempotent: true,
});

// --- Administrator tools that live in the same action files ---------------------

export const adminActivateInvestment = defineToolMeta({
  name: "admin_activate_investment",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Activate a reservation against a bank payment",
  description:
    "Activates a pending reservation whose payment is verified on the bank record: records the bank receipt and issues the partner's receipt and agreement. typedConfirmation must be ACTIVATE. Cannot be undone.",
  inputSchema: withTypedConfirmation(activationSchema),
  destructive: true,
});

export const adminExpireReservation = defineToolMeta({
  name: "admin_expire_reservation",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Expire a pending reservation",
  description:
    "Expires a pending portal reservation that will not be paid. typedConfirmation must be EXPIRE. Cannot be undone.",
  inputSchema: withTypedConfirmation(expireInvestmentInput),
  destructive: true,
});

export const adminListDepositSlips = defineToolMeta({
  name: "admin_list_deposit_slips",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List a reservation's deposit slips",
  description:
    "Lists the deposit slips a partner attached to a pending portal reservation, as the activations page shows them.",
  inputSchema: depositSlipsInput,
});

export const adminViewDepositSlip = defineToolMeta({
  name: "admin_view_deposit_slip",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Open a reservation's deposit slip",
  description:
    "A link, valid for five minutes, to one deposit slip a partner attached to a pending portal reservation.",
  inputSchema: depositSlipInput,
});

export const adminGetReceiptDocument = defineToolMeta({
  name: "admin_get_receipt_document",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Get a partner's receipt PDF",
  description:
    "A download link, valid for five minutes, to any existing receipt PDF. Never creates a missing one.",
  inputSchema: receiptDocumentInput,
});

export const adminGetAgreementDocument = defineToolMeta({
  name: "admin_get_agreement_document",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Get a partner's investment agreement PDF",
  description:
    "A download link, valid for five minutes, to the final agreement PDF of any investment, once it exists.",
  inputSchema: agreementDocumentInput,
});

export const partnerInvestingToolMeta = [
  partnerListInvestmentAccounts,
  partnerSaveInvestmentAccount,
  partnerRenameInvestment,
  partnerGetPortfolio,
  partnerListInvestments,
  partnerGetInvestment,
  partnerGetInvestmentOpportunity,
  partnerGetParticipationAgreement,
  partnerReserveInvestment,
  partnerCancelReservation,
  partnerMoveInvestment,
  partnerGetAgreementDocument,
  partnerGetReceiptDocument,
  partnerIssueReceipt,
  partnerListDepositSlips,
  partnerViewDepositSlip,
  partnerUploadDepositSlip,
  partnerReserveDepositSlipUpload,
  partnerFinalizeDepositSlip,
  partnerRemoveDepositSlip,
  adminActivateInvestment,
  adminExpireReservation,
  adminListDepositSlips,
  adminViewDepositSlip,
  adminGetReceiptDocument,
  adminGetAgreementDocument,
];
