import "server-only";

import { investmentReturnView } from "@/lib/actual-returns";
import type { CommandDb, InvestorCtx } from "@/lib/commands/context";
import {
  anyReservation,
  finalizeDepositSlip,
  listDepositSlips,
  removeDepositSlip,
  reserveDepositSlipUpload,
  uploadDepositSlip,
  viewDepositSlip,
} from "@/lib/commands/deposit-slips";
import {
  moveInvestmentAccount,
  saveInvestmentAccount,
} from "@/lib/commands/investment-accounts";
import {
  activateInvestment,
  cancelInvestment,
  expireInvestment,
  renameInvestment,
  requestInvestment,
} from "@/lib/commands/investments";
import {
  adminReceiptDocument,
  issueInvestmentReceipt,
} from "@/lib/commands/receipts";
import { fail, ok, type CommandFailure } from "@/lib/commands/result";
import { renderAgreementProjectedRate } from "@/lib/agreements/projected-rate";
import type { DepositSlip } from "@/lib/deposit-slips";
import { bpsToPercent, date, enumLabel, ugxWhole } from "@/lib/format";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import {
  canChooseMaturity,
  investmentCycleTitle,
  investmentRecordedDate,
  isPastInvestment,
  pendingReinvestmentCycle,
  pendingReinvestmentDue,
  reinvestmentLinks,
  type LinkedInvestment,
  type ReinvestmentDue,
} from "@/lib/investments";
import {
  maturityChoiceLabel,
  maturityInstructionTerms,
  maturityPayoutDateIso,
  safeFulfilledSplits,
} from "@/lib/maturity";
import { MCP_SIGNED_URL_SECONDS } from "@/lib/mcp/limits";
import {
  cursorOffset,
  defineTool,
  invalidCursor,
  offsetPage,
  pageLimit,
} from "@/lib/mcp/tool";
import {
  investmentStatusLabel,
  recordOriginLabel,
} from "@/lib/partner-portfolio";
import {
  agreementPdfUrl,
  getAgreementCycleRate,
  getParticipationAgreement,
  receiptPdfUrl,
} from "@/lib/queries/documents";
import { listInvestmentAccounts } from "@/lib/queries/investment-accounts";
import {
  getCycleSummary,
  getMaturityInstruction,
  getOpenCycle,
  getOpenCycleWithAgreement,
  getOpenPortalCycle,
  getPartnerInvestment,
  getReceivingBank,
  hasNextOfKin,
  listActivePayoutDestinations,
  listInvestmentAccountMoves,
  listPartnerInvestments,
  onlyRecordsVisibleToPartner,
  placementCardView,
  portfolioTotals,
  seesCurrentOfferings,
  type PartnerInvestmentRow,
} from "@/lib/queries/investments";
import { MIN_INVESTMENT_UGX } from "@/lib/validation";

import * as meta from "@/lib/mcp/tools/partner-investing.meta";
import { fromTypedConfirmation } from "@/lib/mcp/tools/shared";

// Every partner handler reads with the service-role client, so the owner
// filter inside each query (always ctx.userId) is the only line of defence,
// and what row-level security adds for a signed-in partner is applied by
// hand: imported records only from accepted batches, and cycles, agreement
// texts and bank details only for an active, KYC-verified partner.

const LINK_MINUTES = MCP_SIGNED_URL_SECONDS / 60;

function one<T>(value: T | T[] | null | undefined): T | undefined {
  return Array.isArray(value) ? value[0] : (value ?? undefined);
}

function retryLater(code: string, message: string): CommandFailure {
  return fail(code, message, { retryable: true });
}

const ACCOUNTS_UNAVAILABLE = () =>
  retryLater("accounts_unavailable", "Could not load investment accounts.");
const INVESTMENTS_UNAVAILABLE = () =>
  retryLater("investments_unavailable", "Could not load investments.");
const ACCOUNT_NOT_FOUND = () =>
  fail(
    "account_not_found",
    "That is not one of your investment accounts. List them with partner_list_investment_accounts.",
  );
const INVESTMENT_NOT_FOUND = () =>
  fail(
    "investment_not_found",
    "That is not one of your investments. List them with partner_list_investments.",
  );

type Account = { id: string; name: string; archived_at: string | null };

/** The caller's accounts and, when one was asked for, that account. */
async function accountScope(ctx: InvestorCtx, db: CommandDb, accountId?: string) {
  const accounts = await listInvestmentAccounts(db, ctx.userId);
  if (!accounts) return { failure: ACCOUNTS_UNAVAILABLE() };
  const selected = accountId
    ? accounts.find((account) => account.id === accountId)
    : null;
  if (selected === undefined) return { failure: ACCOUNT_NOT_FOUND() };
  return { accounts, selected };
}

/** The caller's listed placements in scope, as a partner page would show them. */
async function placementsInScope(
  ctx: InvestorCtx,
  db: CommandDb,
  accounts: Account[],
  selected: Account | null,
) {
  const rows = await listPartnerInvestments(
    db,
    ctx.userId,
    selected ? [selected.id] : accounts.map((account) => account.id),
  );
  if (!rows) return null;
  return onlyRecordsVisibleToPartner(db, rows);
}

function isPast(row: PartnerInvestmentRow) {
  return isPastInvestment(row, row.maturity_instructions?.status);
}

function linkedItem(link: LinkedInvestment | null) {
  return link
    ? { investment_id: link.investmentId, cycle_title: link.cycleTitle }
    : null;
}

function pendingItem(
  cycle: { name: string; maturity_date: string },
  due: ReinvestmentDue | null,
) {
  return {
    cycle_name: cycle.name,
    maturity_date: cycle.maturity_date,
    expected_active_by: due?.expectedActiveBy ?? null,
    overdue: due?.overdue ?? false,
  };
}

/** One placement as its card shows it. */
function placementItem(row: PartnerInvestmentRow, accounts: Account[]) {
  const card = placementCardView(row, accounts);
  const pending = one(card.pendingReinvestment);
  return {
    investment_id: card.investmentId,
    account_id: row.account_id,
    account_name: card.accountName ?? null,
    alias: card.alias,
    title: card.name,
    cycle_title: card.defaultTitle,
    status: card.status,
    status_label: card.statusLabel,
    principal_ugx: Number(card.principalUgx),
    return_basis: card.returnBasis,
    return_pending: card.returnPending,
    return_revisable: card.returnRevisable,
    profit_ugx: card.profitUgx,
    payout_ugx: card.payoutUgx,
    maturity_date: card.maturityDate,
    started_at: card.startIso,
    recorded_date: card.recordedDate ?? null,
    reinvested_from: linkedItem(card.reinvestedFrom),
    reinvested_into: linkedItem(card.reinvestedInto),
    pending_reinvestment: pending
      ? pendingItem(pending, card.pendingReinvestmentDue)
      : null,
    maturity_choice_available: card.detailAction,
    cancellable: row.status === "reserved",
    past: isPast(row),
  };
}

function slipItem(slip: DepositSlip) {
  return {
    id: slip.id,
    mime: slip.mime,
    bytes: slip.bytes,
    created_at: slip.created_at,
    expires_at: slip.expires_at,
  };
}

type LinkData = { url: string };

function pdfLink(name: string) {
  return (data: LinkData) => [
    { uri: data.url, name, mimeType: "application/pdf" },
  ];
}

export const partnerInvestingTools = [
  defineTool(meta.partnerListInvestmentAccounts, {
    handler: async (ctx) => {
      // Service-role read: the owner filter inside the query is the only line.
      const accounts = await listInvestmentAccounts(ctx.db, ctx.userId);
      if (!accounts) return ACCOUNTS_UNAVAILABLE();
      return ok(
        accounts.length === 1
          ? "1 investment account."
          : `${accounts.length} investment accounts.`,
        { accounts },
      );
    },
  }),

  defineTool(meta.partnerSaveInvestmentAccount, {
    handler: (ctx, input) => saveInvestmentAccount(ctx, input),
  }),

  defineTool(meta.partnerRenameInvestment, {
    // No session client here: the command checks ownership with its explicit
    // owner filter on the service-role client.
    handler: (ctx, input) => renameInvestment(ctx, input),
  }),

  // --- Portfolio and investment records -------------------------------------

  defineTool(meta.partnerGetPortfolio, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const scope = await accountScope(ctx, db, input.accountId);
      if (scope.failure) return scope.failure;
      const { accounts, selected } = scope;
      const now = new Date().toISOString();
      const [investments, cycle, kin] = await Promise.all([
        placementsInScope(ctx, db, accounts, selected),
        seesCurrentOfferings(ctx.profile) ? getOpenCycle(db, now) : null,
        hasNextOfKin(db, ctx.userId),
      ]);
      if (!investments) return INVESTMENTS_UNAVAILABLE();
      const totals = portfolioTotals(investments);
      return ok("Portfolio overview.", {
        account: selected
          ? { id: selected.id, name: selected.name }
          : { id: null, name: "All accounts" },
        test_account: ctx.profile.is_test,
        eligible_to_invest: ctx.profile.kyc_status === "verified" && kin,
        summary: {
          principal_ugx: totals.principal,
          projected_value_ugx: totals.projected,
          active_count: totals.activeCount,
          on_actual_return_count: totals.actualCount,
          matured_count: totals.maturedCount,
        },
        current_opportunity: cycle
          ? {
              cycle_name: cycle.name,
              projected_return_bps: cycle.projected_return_bps,
              maturity_date: cycle.maturity_date,
              closes_at: cycle.closes_at,
            }
          : null,
        investment_count: investments.length,
        past_investment_count: investments.filter(isPast).length,
      });
    },
  }),

  defineTool(meta.partnerListInvestments, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const limit = pageLimit(input);
      const db = ctx.db;
      const scope = await accountScope(ctx, db, input.accountId);
      if (scope.failure) return scope.failure;
      const { accounts, selected } = scope;
      const investments = await placementsInScope(ctx, db, accounts, selected);
      if (!investments) return INVESTMENTS_UNAVAILABLE();
      const listed =
        input.includePast === false
          ? investments.filter((row) => !isPast(row))
          : investments;
      // A partner holds few placements: the page loads them all, and so does
      // this; the cursor pages through that one ordered list.
      const page = offsetPage(
        listed
          .slice(offset, offset + limit + 1)
          .map((row) => placementItem(row, accounts)),
        limit,
        offset,
      );
      return ok(
        listed.length === 1 ? "1 investment." : `${listed.length} investments.`,
        { ...page, total: listed.length },
      );
    },
  }),

  defineTool(meta.partnerGetInvestment, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const found = await getPartnerInvestment(db, ctx.userId, input.investmentId);
      const [data] = found ? await onlyRecordsVisibleToPartner(db, [found]) : [];
      if (!data) return INVESTMENT_NOT_FOUND();
      const [accounts, moves] = await Promise.all([
        listInvestmentAccounts(db, ctx.userId),
        listInvestmentAccountMoves(db, ctx.userId, data.id),
      ]);
      if (!accounts) return ACCOUNTS_UNAVAILABLE();
      const account = accounts.find((item) => item.id === data.account_id);
      const accountName = (accountId: string) =>
        accounts.find((item) => item.id === accountId)?.name ??
        "Another account";
      const moveDestinations =
        process.env.INVESTMENT_ACCOUNT_MOVES_ENABLED === "true" &&
        account &&
        (data.status === "reserved" || data.status === "active")
          ? accounts.filter(
              (option) => option.id !== account.id && !option.archived_at,
            )
          : [];
      const agreement = one(data.investment_agreements);
      const acceptedOffline = (
        Array.isArray(data.bank_receipts)
          ? data.bank_receipts
          : [data.bank_receipts]
      ).some((payment) => payment?.allocation_kind === "offline_placement");
      const receipt = one(data.investment_receipts);
      const isMatured = canChooseMaturity(data);
      const nowIso = new Date().toISOString();
      const [instruction, destinations, assignedCycleRow] = isMatured
        ? await Promise.all([
            getMaturityInstruction(db, ctx.userId, data.id),
            listActivePayoutDestinations(db, ctx.userId),
            seesCurrentOfferings(ctx.profile)
              ? getOpenPortalCycle(db, nowIso)
              : null,
          ])
        : [null, null, null];
      const recordedCycle = instruction?.target_cycle_id
        ? await getCycleSummary(db, instruction.target_cycle_id)
        : null;
      const sourceCycle = one(data.investment_cycles);
      const returns = investmentReturnView(data, sourceCycle);
      const cycleTitle = investmentCycleTitle(sourceCycle?.name);
      const pendingCycle = pendingReinvestmentCycle(instruction, recordedCycle);
      const links = reinvestmentLinks(data);
      const recordedDate = investmentRecordedDate(
        receipt,
        data.status,
        data.requested_at,
      );
      const reservedInPortal =
        data.status === "reserved" && data.record_origin === "portal";

      let maturity = null;
      if (isMatured) {
        const assignedVersion = one(assignedCycleRow?.agreement_versions);
        const awaitingConfirmation =
          instruction?.status === "processing" &&
          instruction.proposed_actual_roi_ugx != null &&
          instruction.confirmed_actual_roi_ugx !==
            instruction.proposed_actual_roi_ugx;
        const proposed =
          instruction && awaitingConfirmation
            ? safeFulfilledSplits(
                Number(data.principal_ugx),
                Number(instruction.proposed_actual_roi_ugx),
                instruction.choice,
                instruction.requested_withdrawal_ugx == null
                  ? undefined
                  : {
                      requestedWithdrawalUgx: Number(
                        instruction.requested_withdrawal_ugx,
                      ),
                      projectedPayoutUgx: Number(
                        instruction.projected_payout_ugx,
                      ),
                      projectedReinvestUgx: Number(
                        instruction.projected_reinvest_ugx,
                      ),
                      projectedTotalUgx:
                        Number(instruction.projected_payout_ugx) +
                        Number(instruction.projected_reinvest_ugx),
                    },
              )
            : null;
        maturity = {
          payout_date: maturityPayoutDateIso(data.maturity_date),
          projected_return_ugx: Number(data.projected_return_ugx),
          choice_can_be_submitted:
            !instruction || instruction.status === "requested",
          instruction: instruction
            ? {
                id: instruction.id,
                status: instruction.status,
                choice: instruction.choice,
                choice_label: maturityChoiceLabel(instruction.choice),
                terms: maturityInstructionTerms(
                  instruction.choice,
                  instruction.requested_withdrawal_ugx,
                ),
                amount_basis:
                  instruction.amount_basis === "actual" ? "actual" : "projected",
                requested_withdrawal_ugx: instruction.requested_withdrawal_ugx,
                payout_ugx: instruction.projected_payout_ugx,
                reinvest_ugx: instruction.projected_reinvest_ugx,
                revision_requested_note:
                  instruction.status === "requested"
                    ? instruction.resolution_notes
                    : null,
                amounts_to_confirm: awaitingConfirmation
                  ? proposed
                    ? {
                        actual_return_ugx: Number(
                          instruction.proposed_actual_roi_ugx,
                        ),
                        payout_ugx: proposed.payoutUgx,
                        reinvest_ugx: proposed.reinvestUgx,
                      }
                    : "unavailable"
                  : null,
                fulfilled:
                  instruction.status === "fulfilled"
                    ? {
                        payout_ugx: instruction.actual_payout_ugx ?? 0,
                        reinvest_ugx: instruction.actual_reinvest_ugx ?? 0,
                        actual_return_ugx: instruction.actual_roi_ugx ?? 0,
                      }
                    : null,
              }
            : null,
          reinvestment_cycle: returns.actualReturnBps != null && assignedCycleRow
            ? {
                id: assignedCycleRow.id,
                name: assignedCycleRow.name,
                maturity_date: assignedCycleRow.maturity_date,
                agreement_version_id:
                  assignedCycleRow.agreement_version_id ?? "",
                agreement_title:
                  assignedVersion?.title ?? "Participation agreement",
              }
            : null,
          saved_payout_destinations: destinations ?? [],
          investment_limit_ugx: effectiveInvestmentLimit(
            ctx.profile.investment_limit_ugx,
          ),
        };
      }

      return ok("Investment record.", {
        investment_id: data.id,
        title: data.alias || cycleTitle,
        alias: data.alias,
        cycle_title: cycleTitle,
        status: data.status,
        status_label:
          data.payout_basis === "reported_paid"
            ? "Reported paid"
            : investmentStatusLabel(data.status),
        account: {
          id: data.account_id,
          name: account?.name ?? "Main Account",
        },
        principal_ugx: Number(data.principal_ugx),
        returns: {
          basis: returns.basis,
          profit_ugx: returns.profitUgx,
          value_ugx: returns.valueUgx,
          projected_return_bps: data.projected_return_bps ?? 3000,
          projected_profit_ugx: returns.projectedProfitUgx,
          projected_value_ugx: returns.projectedValueUgx,
          actual_return_bps: returns.actualReturnBps,
          actual_return_pending: returns.pending,
          actual_return_may_be_revised: returns.revisable,
        },
        recorded_date: recordedDate ?? null,
        investment_window:
          sourceCycle?.opens_at && sourceCycle?.closes_at
            ? { opens_at: sourceCycle.opens_at, closes_at: sourceCycle.closes_at }
            : null,
        maturity_date: data.maturity_date,
        record_source: recordOriginLabel(data.record_origin),
        agreement: {
          id: agreement?.id ?? null,
          status: agreement?.pdf_status
            ? enumLabel(agreement.pdf_status)
            : acceptedOffline
              ? "Accepted offline"
              : "Legacy agreement not digitized",
          pdf_ready: agreement?.pdf_status === "ready",
        },
        receipt: receipt
          ? {
              id: receipt.id,
              receipt_number: receipt.receipt_number,
              pdf_status: receipt.pdf_status,
            }
          : null,
        deposit_slips: {
          applicable: reservedInPortal,
          uploads_enabled:
            reservedInPortal && process.env.DEPOSIT_SLIPS_ENABLED === "true",
        },
        actions: {
          cancel_reservation: data.status === "reserved",
          issue_receipt: data.status === "active",
          choose_maturity: isMatured,
          move_to_accounts: moveDestinations.map((option) => ({
            id: option.id,
            name: option.name,
          })),
        },
        account_moves: (moves ?? []).map((entry) => ({
          from_account: accountName(entry.from_account_id),
          to_account: accountName(entry.to_account_id),
          moved_at: entry.moved_at,
        })),
        reinvested_from: linkedItem(links.reinvestedFrom),
        reinvested_into: linkedItem(links.reinvestedInto),
        pending_reinvestment: pendingCycle
          ? pendingItem(pendingCycle, pendingReinvestmentDue(pendingCycle))
          : null,
        reinvested_under_offline_authorization: Boolean(
          data.offline_settlement_id,
        ),
        expired: data.status === "expired",
        maturity,
      });
    },
  }),

  defineTool(meta.partnerGetInvestmentOpportunity, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const scope = await accountScope(ctx, db, input.accountId);
      if (scope.failure) return scope.failure;
      const { accounts, selected } = scope;
      const offered = seesCurrentOfferings(ctx.profile);
      const now = new Date().toISOString();
      const [cycle, kin, bank] = await Promise.all([
        offered ? getOpenCycleWithAgreement(db, now) : null,
        hasNextOfKin(db, ctx.userId),
        offered ? getReceivingBank(db) : null,
      ]);
      // The same order of reasons as the page.
      const blocked = !cycle
        ? {
            code: "no_open_cycle",
            message:
              "No cycle is open. OURMU will email approved partners when a new cycle is available.",
          }
        : !kin
          ? {
              code: "next_of_kin_required",
              message:
                "Complete your profile first. Next-of-kin details are required for the final agreement.",
            }
          : ctx.profile.kyc_status !== "verified"
            ? {
                code: "kyc_required",
                message:
                  "KYC verification is required. An administrator must complete offline verification before you can invest.",
              }
            : null;
      const agreement = one(cycle?.agreement_versions);
      const open = cycle && !blocked;
      return ok(
        blocked ? blocked.message : `The ${cycle!.name} cycle is open.`,
        {
          can_reserve: Boolean(open),
          blocked_reason: blocked,
          account: selected
            ? {
                id: selected.id,
                name: selected.name,
                archived: Boolean(selected.archived_at),
              }
            : null,
          open_accounts: accounts
            .filter((account) => !account.archived_at)
            .map((account) => ({ id: account.id, name: account.name })),
          cycle: open
            ? {
                id: cycle.id,
                name: cycle.name,
                projected_return_percent: bpsToPercent(
                  cycle.projected_return_bps,
                ),
                maturity_date: cycle.maturity_date,
                closes_at: cycle.closes_at,
              }
            : null,
          agreement:
            open && agreement
              ? {
                  id: agreement.id,
                  title: agreement.title ?? "Current agreement",
                  version: agreement.version,
                  content_hash: agreement.content_hash,
                }
              : null,
          minimum_ugx: MIN_INVESTMENT_UGX,
          limit_ugx: effectiveInvestmentLimit(ctx.profile.investment_limit_ugx),
          receiving_bank: open && bank ? bank : null,
          notes: open
            ? [
                "Each request creates a separate investment placement, subject to the cumulative cycle limit and the remaining cycle capacity.",
                "Reservations do not expire automatically. Transfer only after reserving, using the exact amount shown on the reservation.",
                "The projected return is a projection, not a guarantee.",
              ]
            : [],
        },
      );
    },
  }),

  defineTool(meta.partnerGetParticipationAgreement, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const unavailable = fail(
        "agreement_not_found",
        "That agreement version is not available. Take the id from partner_get_investment_opportunity.",
      );
      if (!seesCurrentOfferings(ctx.profile)) return unavailable;
      const agreement = await getParticipationAgreement(
        db,
        input.agreementVersionId,
      );
      if (!agreement) return unavailable;
      let markdown = agreement.template_markdown;
      if (input.cycleId !== undefined) {
        const cycle = await getAgreementCycleRate(
          db,
          input.agreementVersionId,
          input.cycleId,
        );
        if (!cycle)
          return fail(
            "cycle_not_found",
            "That cycle does not use this agreement version. Leave cycleId out, or take both ids from partner_get_investment_opportunity.",
          );
        markdown = renderAgreementProjectedRate(
          markdown,
          cycle.projected_return_bps,
        );
      }
      return ok(`Agreement version ${agreement.version}: ${agreement.title}.`, {
        agreement_version_id: input.agreementVersionId,
        title: agreement.title,
        version: agreement.version,
        notice:
          "Review this agreement before accepting it. Details shown in double braces are filled from your investment request in the final agreement.",
        markdown,
      });
    },
  }),

  defineTool(meta.partnerReserveInvestment, {
    // The summary names what the account holder must recognise: the amount,
    // the account, the cycle and the exact agreement. The revision carries
    // the cycle and the agreement's version and content hash, so a code
    // issued for one text or cycle cannot accept another.
    preview: async (ctx, input) => {
      const db = ctx.db;
      const accounts = await listInvestmentAccounts(db, ctx.userId);
      if (!accounts) return ACCOUNTS_UNAVAILABLE();
      const account = accounts.find((item) => item.id === input.accountId);
      if (!account || account.archived_at)
        return fail(
          "investment_account_unavailable",
          "This investment account is unavailable. Choose an active account and try again.",
        );
      const cycle = seesCurrentOfferings(ctx.profile)
        ? await getOpenCycleWithAgreement(db, new Date().toISOString())
        : null;
      if (!cycle)
        return fail(
          "no_open_cycle",
          "No investment cycle is currently open for reservations. Read partner_get_investment_opportunity for the reason.",
        );
      const agreement = one(cycle.agreement_versions);
      if (cycle.id !== input.cycleId)
        return fail(
          "cycle_changed",
          "The investment cycle changed. Read partner_get_investment_opportunity again, review the current terms, and accept the agreement again.",
        );
      if (!agreement || agreement.id !== input.agreementVersionId)
        return fail(
          "agreement_changed",
          "The participation agreement changed. Read partner_get_investment_opportunity again, review the current agreement, and accept it again.",
        );
      const limitUgx = effectiveInvestmentLimit(
        ctx.profile.investment_limit_ugx,
      );
      const amount = Number(input.principalUgx);
      if (
        !Number.isFinite(amount) ||
        amount < MIN_INVESTMENT_UGX ||
        amount > limitUgx
      )
        return fail(
          "invalid_reservation",
          `Enter a whole-shilling amount from ${ugxWhole(MIN_INVESTMENT_UGX)} to ${ugxWhole(limitUgx)} and accept the current agreement.`,
        );
      return ok("Preview.", {
        summary: `Reserve a new investment of ${ugxWhole(amount)} in ${ctx.profile.legal_name}'s name, in the investment account "${account.name}", in the ${cycle.name} cycle (projected return ${bpsToPercent(cycle.projected_return_bps)}%, a projection and not a guarantee; maturity ${date(cycle.maturity_date)}).\n\nThis also accepts, for ${ctx.profile.legal_name}, the agreement "${agreement.title}" (version ${agreement.version}, content hash ${agreement.content_hash}). It is a legally significant acceptance.\n\nThe reservation stays pending until the exact amount is transferred and an administrator activates it.`,
        revision: `${cycle.id}:${agreement.id}:${agreement.version}:${agreement.content_hash}`,
      });
    },
    handler: async (ctx, input) => {
      const result = await requestInvestment(ctx, input);
      if (!result.ok) return result;
      // What the page shows next to a new reservation: where to pay.
      const bank = seesCurrentOfferings(ctx.profile)
        ? await getReceivingBank(ctx.db)
        : null;
      return ok(result.message, {
        ...result.data,
        principalUgx: Number(input.principalUgx),
        receivingBank: bank,
      });
    },
  }),

  defineTool(meta.partnerCancelReservation, {
    handler: (ctx, input) => cancelInvestment(ctx, input),
  }),

  defineTool(meta.partnerMoveInvestment, {
    handler: async (ctx, input, call) => {
      const result = await moveInvestmentAccount(ctx, input);
      // The database function writes its audit row under the request id from
      // the arguments. Record it against the call, so the row is shown as
      // made by the agent.
      if (result.ok && !result.data.replayed)
        call.linkRequestId(input.requestId);
      return result;
    },
  }),

  // --- Documents --------------------------------------------------------------

  defineTool(meta.partnerGetAgreementDocument, {
    handler: async (ctx, input) => {
      const url = await agreementPdfUrl(ctx.db, {
        agreementId: input.agreementId,
        ownerId: ctx.userId,
        seconds: MCP_SIGNED_URL_SECONDS,
      });
      if (!url)
        return fail(
          "agreement_not_ready",
          "The final PDF is generated after activation. If generation failed, OURMU staff can retry it without reversing your investment.",
        );
      return ok(
        `Your activated agreement is ready. The download link expires after ${LINK_MINUTES} minutes.`,
        { url, expires_in_seconds: MCP_SIGNED_URL_SECONDS },
      );
    },
    links: pdfLink("Investment agreement (PDF)"),
    sensitiveResult: true,
  }),

  defineTool(meta.partnerGetReceiptDocument, {
    handler: async (ctx, input) => {
      const url = await receiptPdfUrl(ctx.db, {
        receiptId: input.receiptId,
        ownerId: ctx.userId,
        seconds: MCP_SIGNED_URL_SECONDS,
      });
      if (!url)
        return fail(
          "receipt_not_ready",
          "The receipt PDF is generating or generation failed. If it failed, OURMU staff can retry it without reversing your investment — check back shortly.",
        );
      return ok(
        `Your receipt is ready. The download link expires after ${LINK_MINUTES} minutes.`,
        { url, expires_in_seconds: MCP_SIGNED_URL_SECONDS },
      );
    },
    links: pdfLink("Investment receipt (PDF)"),
    sensitiveResult: true,
  }),

  defineTool(meta.partnerIssueReceipt, {
    handler: async (ctx, input) => {
      const result = await issueInvestmentReceipt(ctx, input, {
        seconds: MCP_SIGNED_URL_SECONDS,
      });
      if (!result.ok) return result;
      return ok(
        `Receipt ${result.data.receiptNumber} is ready. The download link expires after ${LINK_MINUTES} minutes.`,
        { ...result.data, expiresInSeconds: MCP_SIGNED_URL_SECONDS },
      );
    },
    links: pdfLink("Investment receipt (PDF)"),
    sensitiveResult: true,
  }),

  // --- Deposit slips ------------------------------------------------------------

  defineTool(meta.partnerListDepositSlips, {
    handler: async (ctx, input) => {
      const result = await listDepositSlips(ctx, input);
      if (!result.ok) return result;
      return ok(`${result.data.slips.length} of 3 deposit slips attached.`, {
        slips: result.data.slips.map(slipItem),
        uploads_enabled: process.env.DEPOSIT_SLIPS_ENABLED === "true",
      });
    },
  }),

  defineTool(meta.partnerViewDepositSlip, {
    handler: async (ctx, input) => {
      const result = await viewDepositSlip(ctx, input, {
        seconds: MCP_SIGNED_URL_SECONDS,
      });
      if (!result.ok) return result;
      return ok(`Deposit slip link, valid for ${LINK_MINUTES} minutes.`, {
        ...result.data,
        expires_in_seconds: MCP_SIGNED_URL_SECONDS,
      });
    },
    links: (data: { url: string; mime: string | null }) => [
      {
        uri: data.url,
        name: "Deposit slip",
        ...(data.mime ? { mimeType: data.mime } : {}),
      },
    ],
    sensitiveResult: true,
  }),

  defineTool(meta.partnerUploadDepositSlip, {
    handler: (ctx, input) => uploadDepositSlip(ctx, input),
  }),

  defineTool(meta.partnerReserveDepositSlipUpload, {
    handler: (ctx, input) => reserveDepositSlipUpload(ctx, input),
    // The upload URL carries a token: it is never kept in the call log.
    sensitiveResult: true,
  }),

  defineTool(meta.partnerFinalizeDepositSlip, {
    handler: (ctx, input) => finalizeDepositSlip(ctx, input),
  }),

  defineTool(meta.partnerRemoveDepositSlip, {
    handler: (ctx, input) => removeDepositSlip(ctx, input),
  }),

  // --- Administrator tools that live in the same action files -------------------

  defineTool(meta.adminActivateInvestment, {
    handler: (ctx, input) => activateInvestment(ctx, fromTypedConfirmation(input)),
  }),

  defineTool(meta.adminExpireReservation, {
    // The typed phrase was checked with the arguments; the command sends
    // EXPIRE to the database function itself, as the action does.
    handler: (ctx, input) =>
      expireInvestment(ctx, { investmentId: input.investmentId }),
  }),

  defineTool(meta.adminListDepositSlips, {
    handler: async (ctx, input) => {
      const result = await listDepositSlips(ctx, input, anyReservation(ctx));
      if (!result.ok) return result;
      return ok(`${result.data.slips.length} of 3 deposit slips attached.`, {
        slips: result.data.slips.map(slipItem),
      });
    },
  }),

  defineTool(meta.adminViewDepositSlip, {
    handler: async (ctx, input) => {
      const result = await viewDepositSlip(ctx, input, {
        seconds: MCP_SIGNED_URL_SECONDS,
        scope: anyReservation(ctx),
      });
      if (!result.ok) return result;
      return ok(`Deposit slip link, valid for ${LINK_MINUTES} minutes.`, {
        ...result.data,
        expires_in_seconds: MCP_SIGNED_URL_SECONDS,
      });
    },
    links: (data: { url: string; mime: string | null }) => [
      {
        uri: data.url,
        name: "Deposit slip",
        ...(data.mime ? { mimeType: data.mime } : {}),
      },
    ],
    sensitiveResult: true,
  }),

  defineTool(meta.adminGetReceiptDocument, {
    handler: async (ctx, input) => {
      const result = await adminReceiptDocument(ctx, input, {
        seconds: MCP_SIGNED_URL_SECONDS,
      });
      if (!result.ok) return result;
      return ok(
        `Receipt ${result.data.receiptNumber}. The download link expires after ${LINK_MINUTES} minutes.`,
        { ...result.data, expiresInSeconds: MCP_SIGNED_URL_SECONDS },
      );
    },
    links: pdfLink("Investment receipt (PDF)"),
    sensitiveResult: true,
  }),

  defineTool(meta.adminGetAgreementDocument, {
    handler: async (ctx, input) => {
      const url = await agreementPdfUrl(ctx.db, {
        agreementId: input.agreementId,
        ownerId: null,
        seconds: MCP_SIGNED_URL_SECONDS,
      });
      if (!url)
        return fail(
          "agreement_not_ready",
          "The final PDF is generated after activation. If generation failed, retry the agreement job; the investment is not affected.",
        );
      return ok(
        `Agreement PDF link, valid for ${LINK_MINUTES} minutes.`,
        { url, expires_in_seconds: MCP_SIGNED_URL_SECONDS },
      );
    },
    links: pdfLink("Investment agreement (PDF)"),
    sensitiveResult: true,
  }),
];
