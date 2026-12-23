import { z } from "zod";

import { depositAllocationSchema } from "@/lib/bank-deposits";
import {
  cycleReturnPreviewInput,
  cycleReturnRecordInput,
} from "@/lib/commands/cycle-returns.input";
import { offlineRevocationInput } from "@/lib/commands/offline-reinvestment.input";
import { pageInput } from "@/lib/mcp/pagination";
import {
  offlineCompletionSchema,
  offlineReinvestmentSchema,
} from "@/lib/offline-reinvestment";
import { PORTFOLIO_FILTERS, type PortfolioFilter } from "@/lib/partner-portfolio";
import { REPORT_VIEWS, type ReportView } from "@/lib/report-metrics";
import { withTypedConfirmation } from "@/lib/mcp/tools/shared";
import { defineToolMeta } from "@/lib/mcp/types";
import { standingTermsSchema } from "@/lib/validation";

// Administrator tools for activations, bank deposits, maturities, offline
// reinvestment, payouts, cycle returns, the investment register, partners and
// reports, and the partner tools that live in src/actions/maturity.ts. Pure
// data: no server imports. Handlers are in admin-money.ts.

export const adminAllocateBankDeposit = defineToolMeta({
  name: "admin_allocate_bank_deposit",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Allocate a verified bank deposit",
  description:
    "Posts one verified bank deposit across a partner's reservations and offline placements. Take requestId, cycleId and agreementHash from the deposit review. identityVerified and splitVerified must be \"yes\" and typedConfirmation must be ALLOCATE. Cannot be undone here.",
  inputSchema: withTypedConfirmation(depositAllocationSchema),
  destructive: true,
});

export const partnerAcceptStandingTerms = defineToolMeta({
  name: "partner_accept_standing_terms",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Accept standing reinvest terms",
  description:
    "Signs the caller's standing authorization to reinvest unanswered maturities in full under one approved agreement version. This is an agreement acceptance made in the account holder's name.",
  inputSchema: standingTermsSchema,
});

export const partnerRevokeStandingTerms = defineToolMeta({
  name: "partner_revoke_standing_terms",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Revoke standing reinvest terms",
  description:
    "Withdraws the caller's standing reinvest authorization. Future unanswered maturities are no longer reinvested automatically.",
  inputSchema: z.object({}),
  idempotent: true,
});

// --- Ledger: activations, deposits, the register, partners, offline
// reinvestment, cycle returns and reports. ---

const reportPeriodInput = {
  from: z.iso
    .date()
    .optional()
    .describe("First day (Kampala). Give from and to together; omit both for month to date."),
  to: z.iso.date().optional().describe("Last day, not after today."),
};
const reportViewInput = z
  .enum(Object.keys(REPORT_VIEWS) as [ReportView, ...ReportView[]]);

export const adminListPendingActivations = defineToolMeta({
  name: "admin_list_pending_activations",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List reservations awaiting activation",
  description:
    "Portal reservations waiting for their bank payment, oldest first: partner, account, cycle, amount, dates and uploaded deposit slips.",
  inputSchema: z.object({ ...pageInput }),
});

export const adminListBankDeposits = defineToolMeta({
  name: "admin_list_bank_deposits",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List recent bank deposits",
  description:
    "The 25 most recently posted split bank deposits, newest first: who posted each, the instruction evidence and the allocation lines.",
  inputSchema: z.object({ ...pageInput }),
});

export const adminReviewDeposit = defineToolMeta({
  name: "admin_review_deposit",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Review a deposit before allocating it",
  description:
    "For one partner and Uganda payment date: the cycle, its agreement, the partner's accounts, pending reservations, limit and cycle capacity. Returns the requestId, cycleId and agreementHash admin_allocate_bank_deposit requires.",
  inputSchema: z.object({
    partnerId: z.uuid().describe("An active partner's profile id."),
    paidDate: z.iso.date().describe("Payment date on the bank statement."),
  }),
});

export const adminListInvestments = defineToolMeta({
  name: "admin_list_investments",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List the investment register",
  description:
    "Investment records, newest first, optionally for one partner or cycle: owner, account, cycle, units, amounts, dates, origin, status and receipt.",
  inputSchema: z.object({
    ...pageInput,
    partner: z
      .string()
      .max(60)
      .optional()
      .describe('"profile:<id>" or "legacy:<id>".'),
    cycleId: z.uuid().optional(),
  }),
});

export const adminSearchPartners = defineToolMeta({
  name: "admin_search_partners",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Search partners",
  description:
    "Portal partners and unclaimed imported partners by name or email, in name order: emails, access and KYC status, test flag.",
  inputSchema: z.object({
    ...pageInput,
    query: z.string().max(80).optional(),
    unclaimedOnly: z
      .boolean()
      .optional()
      .describe("Only imported partners with no login yet."),
  }),
});

export const adminGetPartnerPortfolio = defineToolMeta({
  name: "admin_get_partner_portfolio",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read one partner's portfolio",
  description:
    "One partner's identity, portfolio totals and investment records, newest first. Totals cover the whole portfolio whatever the filter. A linked imported identity answers with the account that owns its records.",
  inputSchema: z.object({
    ...pageInput,
    kind: z.enum(["profile", "legacy"]).describe("legacy: an imported identity."),
    id: z.string().max(40),
    status: z
      .enum(PORTFOLIO_FILTERS.map((item) => item.value) as [PortfolioFilter, ...PortfolioFilter[]])
      .optional(),
    cycleId: z.string().max(40).optional(),
  }),
});

export const adminListOfflineReinvestmentCandidates = defineToolMeta({
  name: "admin_list_offline_reinvestment_candidates",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List unclaimed matured investments",
  description:
    "Matured investments of imported partners with no login that were not reported paid, earliest maturity first (at most 250). An offline reinvestment can be recorded for these.",
  inputSchema: z.object({ ...pageInput }),
});

export const adminReviewOfflineReinvestment = defineToolMeta({
  name: "admin_review_offline_reinvestment",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Review an offline reinvestment",
  description:
    "For one unclaimed matured investment: the reinvestment amount, destination cycle and agreement, and whether an authorization can be recorded now. Returns the terms admin_record_offline_reinvestment requires.",
  inputSchema: z.object({
    investmentId: z.uuid(),
  }),
});

export const adminListOfflineAuthorizations = defineToolMeta({
  name: "admin_list_offline_authorizations",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List offline reinvestment authorizations",
  description:
    "Offline reinvestment authorizations, newest first: partner, amount, status, destination, evidence, notes, and the investment or revocation reason once decided.",
  inputSchema: z.object({ ...pageInput }),
});

export const adminRecordOfflineReinvestment = defineToolMeta({
  name: "admin_record_offline_reinvestment",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Record an offline reinvestment authorization",
  description:
    "Records retained offline evidence that an unclaimed partner asked to reinvest a matured investment in full. Creates no investment yet. Take the terms from admin_review_offline_reinvestment. The three attestations must describe checks a person really made.",
  inputSchema: offlineReinvestmentSchema,
});

export const adminCompleteOfflineReinvestment = defineToolMeta({
  name: "admin_complete_offline_reinvestment",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Complete an offline reinvestment",
  description:
    "Turns a recorded authorization into the active investment and its receipt, once settlement is due. typedConfirmation must be REINVEST. Cannot be undone here.",
  inputSchema: withTypedConfirmation(offlineCompletionSchema),
  destructive: true,
});

export const adminRevokeOfflineReinvestment = defineToolMeta({
  name: "admin_revoke_offline_reinvestment",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Revoke an offline reinvestment authorization",
  description:
    "Revokes a recorded authorization that has not been completed. Its evidence stays in the audit history.",
  inputSchema: offlineRevocationInput,
  destructive: true,
});

export const adminPreviewCycleActualReturn = defineToolMeta({
  name: "admin_preview_cycle_actual_return",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Preview a cycle's actual return",
  description:
    "What recording this actual return for a cycle would change: investments, principal, profit and the difference from the projection. Changes nothing. Returns the values admin_record_cycle_actual_return requires.",
  inputSchema: cycleReturnPreviewInput,
});

export const adminRecordCycleActualReturn = defineToolMeta({
  name: "admin_record_cycle_actual_return",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Record a cycle's actual return",
  description:
    "Saves the cycle's actual return; partners see it at once. Echo the values of admin_preview_cycle_actual_return: a stale preview is refused. Can be revised until the cycle matures.",
  inputSchema: cycleReturnRecordInput,
  destructive: true,
});

export const adminReportGet = defineToolMeta({
  name: "admin_report_get",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read the investment activity report",
  description:
    "The investment activity report for a period: activations, principal sources, cash activity, retention, partners and the last 12 months, with the comparison period's figures. Excludes test, archived and unaccepted import records.",
  inputSchema: z.object({ ...reportPeriodInput }),
});

export const adminReportDetailsList = defineToolMeta({
  name: "admin_report_details_list",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List the records behind a report figure",
  description:
    "The records behind one figure of the activity report for a period: column labels and rows. The trend view always covers the last 12 months.",
  inputSchema: z.object({
    ...pageInput,
    view: reportViewInput,
    ...reportPeriodInput,
  }),
});

export const adminReportExport = defineToolMeta({
  name: "admin_report_export",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Export report records as CSV",
  description:
    "Returns the records behind one report figure as CSV and records the export in the audit log. To only read the rows, use admin_report_details_list, which records nothing.",
  inputSchema: z.object({ view: reportViewInput, ...reportPeriodInput }),
});

export const adminMoneyToolMeta = [
  adminAllocateBankDeposit,
  adminListPendingActivations,
  adminListBankDeposits,
  adminReviewDeposit,
  adminListInvestments,
  adminSearchPartners,
  adminGetPartnerPortfolio,
  adminListOfflineReinvestmentCandidates,
  adminReviewOfflineReinvestment,
  adminListOfflineAuthorizations,
  adminRecordOfflineReinvestment,
  adminCompleteOfflineReinvestment,
  adminRevokeOfflineReinvestment,
  adminPreviewCycleActualReturn,
  adminRecordCycleActualReturn,
  adminReportGet,
  adminReportDetailsList,
  adminReportExport,
  partnerAcceptStandingTerms,
  partnerRevokeStandingTerms,
];
