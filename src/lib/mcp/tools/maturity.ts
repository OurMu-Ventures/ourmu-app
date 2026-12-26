import "server-only";

import { createHash } from "node:crypto";

import { formatBpsPercent, investmentReturnView } from "@/lib/actual-returns";
import { saveAdminPayoutDestination } from "@/lib/commands/admin-payout";
import { withChannel } from "@/lib/commands/audit";
import type { InvestorCtx } from "@/lib/commands/context";
import {
  beginMaturityProcessing,
  confirmMaturityAmounts,
  fulfillMaturityInstruction,
  involvesPayout,
  involvesReinvestment,
  reopenMaturityInstruction,
  submitMaturityInstruction,
} from "@/lib/commands/maturity";
import { fail, ok } from "@/lib/commands/result";
import { audit } from "@/lib/db";
import { enumLabel, ugx } from "@/lib/format";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import { canChooseMaturity, investmentCycleTitle } from "@/lib/investments";
import {
  UNAVAILABLE_MATURITY_AMOUNTS,
  customWithdrawalError,
  maturityChoiceLabel,
  maturitySplits,
  requiresMaturityAmountConfirmation,
  safeFulfilledSplits,
} from "@/lib/maturity";
import {
  cursorOffset,
  defineTool,
  invalidCursor,
  offsetPage,
  pageLimit,
} from "@/lib/mcp/tool";
import { getPublishedAgreementVersion } from "@/lib/queries/agreements";
import {
  getOpenPortalCycle,
  getPartnerInvestment,
  listActivePayoutDestinations,
  onlyRecordsVisibleToPartner,
  seesCurrentOfferings,
} from "@/lib/queries/investments";
import {
  getAdminMaturityInstruction,
  getMaturityChoiceRevision,
  getMaturityHeldReasons,
  listMaturityInstructions,
  maturityInstructionFacts,
  revealDestination,
  type MaturityInstructionRow,
} from "@/lib/queries/maturity";

import * as meta from "@/lib/mcp/tools/maturity.meta";
import { fromTypedConfirmation } from "@/lib/mcp/tools/shared";

function one<T>(value: T | T[] | null | undefined): T | null {
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

function channelLabel(channel: string) {
  return channel === "bank" ? "Bank" : "Mobile money";
}

// ---------------------------------------------------------------------------
// Partner: the "Matured investment choices" card of the investment page
// ---------------------------------------------------------------------------

/**
 * What the investment page reads for its maturity card, for one of the
 * caller's own investments, for the preview of a choice that reinvests (the
 * agent reads the same card with partner_get_investment). Service-role
 * reads: the owner filter in each
 * query is the only line, and the two rules row-level security adds for a
 * partner (accepted imports only; cycles only for a verified partner) are
 * applied here.
 */
async function loadMaturityCard(ctx: InvestorCtx, investmentId: string) {
  const db = ctx.db;
  const row = await getPartnerInvestment(db, ctx.userId, investmentId);
  const [investment] = row ? await onlyRecordsVisibleToPartner(db, [row]) : [];
  if (!investment) return null;
  const isMatured = canChooseMaturity(investment);
  const offerings = seesCurrentOfferings(ctx.profile);
  const nowIso = new Date().toISOString();
  const [instruction, destinations, assignedCycleRow] = isMatured
    ? await Promise.all([
        getMaturityChoiceRevision(db, ctx.userId, investmentId),
        listActivePayoutDestinations(db, ctx.userId),
        offerings ? getOpenPortalCycle(db, nowIso) : null,
      ])
    : [null, null, null];
  const assignedVersion = assignedCycleRow
    ? one(assignedCycleRow.agreement_versions)
    : null;
  const assignedCycle = assignedCycleRow
    ? {
        id: assignedCycleRow.id,
        name: assignedCycleRow.name,
        maturity_date: assignedCycleRow.maturity_date,
        agreement_version_id: assignedCycleRow.agreement_version_id ?? "",
        agreement_title: assignedVersion?.title ?? "Participation agreement",
      }
    : null;
  const sourceCycle = one(investment.investment_cycles);
  const returns = investmentReturnView(investment, sourceCycle);
  return {
    db,
    investment,
    isMatured,
    instruction,
    destinations: destinations ?? [],
    assignedCycle,
    sourceCycle,
    returns,
    returnBasis: returns.basis === "actual" ? "actual" : "projected",
    limitUgx: effectiveInvestmentLimit(ctx.profile.investment_limit_ugx),
  } as const;
}

const READ_INVESTMENT_AGAIN =
  "Read partner_get_investment again and review the current terms with the account holder.";

// ---------------------------------------------------------------------------
// Admin → Maturity instructions
// ---------------------------------------------------------------------------

/**
 * One instruction as the maturity page draws it. The payout account number
 * is never here: only the last four digits, as in every list.
 */
function instructionView(
  item: MaturityInstructionRow,
  heldReason: string | null,
) {
  const facts = maturityInstructionFacts(item);
  const { source, sourceCycle, alreadyPaid, destinationRow } = facts;
  const destination = alreadyPaid ? null : (destinationRow ?? null);
  return {
    id: item.id,
    status: item.status,
    badge: alreadyPaid
      ? "Reported paid"
      : item.needs_resolution
        ? "Needs resolution"
        : facts.awaitingConfirmation
          ? "Awaiting partner"
          : enumLabel(item.status),
    partner_name: facts.partner?.legal_name ?? "Partner",
    account_name: source?.investment_accounts?.name ?? "Main Account",
    choice: item.choice,
    choice_label: maturityChoiceLabel(item.choice),
    terms: facts.instructionTerms,
    principal_ugx: source?.principal_ugx ?? 0,
    amount_basis: item.amount_basis === "actual" ? "actual" : "projected",
    basis_actual_return_bps:
      item.amount_basis === "actual"
        ? (item.basis_actual_return_bps ?? 0)
        : null,
    payout_ugx: item.projected_payout_ugx,
    reinvest_ugx: item.projected_reinvest_ugx,
    requested_at: item.created_at,
    target_cycle: facts.target?.name ?? null,
    revision_count: item.revision_count,
    already_paid: alreadyPaid,
    source_cycle: alreadyPaid
      ? null
      : {
          name: sourceCycle?.name ?? null,
          actual_return_bps: sourceCycle?.actual_return_bps ?? null,
          actual_roi_ugx: facts.cycleRoi,
          legacy_settlement: Boolean(sourceCycle?.legacy_settlement),
          actual_return_pending: facts.actualReturnPending,
        },
    proposed: facts.proposal
      ? facts.proposal.split
        ? {
            actual_roi_ugx: item.proposed_actual_roi_ugx,
            payout_ugx: facts.proposal.split.payoutUgx,
            reinvest_ugx: facts.proposal.split.reinvestUgx,
            awaiting_partner_confirmation: facts.awaitingConfirmation,
          }
        : { unavailable: UNAVAILABLE_MATURITY_AMOUNTS }
      : null,
    payout_destination: destination
      ? {
          channel: destination.channel,
          provider_label: destination.provider_label,
          account_name: destination.account_name,
          account_last_four: destination.account_last_four,
          verified_at: item.destination_verified_at,
        }
      : null,
    agreement_acceptance: item.target_cycle_id
      ? {
          accepted: item.agreement_accepted,
          captured_at: item.acceptance_captured_at,
          via_standing_authorization:
            !item.acceptance_captured_at &&
            Boolean(item.standing_authorization_id),
          user_agent: item.acceptance_user_agent,
        }
      : null,
    held_reason: facts.canReopen || facts.heldOnChoice ? heldReason : null,
    resolution_notes: item.resolution_notes,
    fulfilled:
      item.status === "fulfilled"
        ? {
            fulfilled_at: item.fulfilled_at,
            actual_roi_ugx: item.actual_roi_ugx ?? 0,
            payout_ugx: item.actual_payout_ugx ?? 0,
            payout_reference: item.payout_reference,
            reinvest_ugx: item.actual_reinvest_ugx ?? 0,
          }
        : null,
    available_actions: [
      ...(facts.canSaveDestination ? ["save_payout_destination"] : []),
      ...(destination ? ["reveal_payout_destination"] : []),
      ...(facts.canBeginProcessing ? ["begin_processing"] : []),
      ...(facts.canFulfill ? ["fulfill"] : []),
      ...(facts.canReopen ? ["reopen"] : []),
    ],
  };
}

/** Why the page offers no fulfillment form for this instruction. */
function fulfillmentBlock(item: MaturityInstructionRow) {
  const facts = maturityInstructionFacts(item);
  if (facts.alreadyPaid)
    return "This investment was reported paid. Withdrawal and reinvestment processing are unavailable.";
  if (item.status === "fulfilled")
    return "This instruction is already fulfilled.";
  if (item.status === "requested")
    return "Begin processing first (admin_begin_maturity_processing).";
  if (item.needs_resolution)
    return "Held for resolution. Reopen it with notes so the partner can revise and re-confirm.";
  if (facts.actualReturnPending)
    return `Actual return pending for ${facts.sourceCycle?.name ?? "the source cycle"}. Record it on the cycle; fulfillment is blocked until then.`;
  if (facts.awaitingConfirmation)
    return "Awaiting partner confirmation of the proposed actual return. Nothing has been paid or reinvested.";
  return "This instruction cannot be fulfilled now.";
}

/** The fulfillment part of the preview: its fields depend on what is possible. */
type Fulfillment = { available: boolean } & Record<string, unknown>;

const INSTRUCTION_NOT_FOUND =
  "No maturity instruction has that id. List them with admin_list_maturity_instructions.";

export const maturityTools = [
  // -------------------------------------------------------------------------
  // Partner
  // -------------------------------------------------------------------------

  defineTool(meta.partnerSubmitMaturityChoice, {
    // Only a choice that reinvests accepts an agreement; a full withdrawal
    // runs without a code, as the owner decided.
    isCritical: (input) => involvesReinvestment(input.choice),
    // The summary states the amounts, the destination cycle and the exact
    // agreement text version. The revision covers the recorded choice (its
    // revision counter and last change), the cycle, the agreement's content
    // hash and the return basis: a code issued for one state signs no other,
    // and every revision needs a new code.
    preview: async (ctx, input) => {
      const card = await loadMaturityCard(ctx, input.investmentId);
      if (!card || !card.isMatured)
        return fail(
          "investment_not_matured",
          "This investment is not available for withdrawal or reinvestment.",
        );
      const { instruction, returns, assignedCycle, investment } = card;
      if (instruction && instruction.status !== "requested")
        return fail(
          "choice_locked",
          "This choice is already being processed and can no longer be revised.",
        );
      if (returns.actualReturnBps == null)
        return fail(
          "actual_return_pending",
          "Reinvestment is available once the actual return is recorded.",
        );
      if (input.agreementAccepted !== "yes")
        return fail(
          "agreement_not_accepted",
          "Accept the displayed reinvestment agreement to record this choice.",
        );
      if (!assignedCycle || !assignedCycle.agreement_version_id)
        return fail(
          "reinvestment_unavailable",
          "Reinvestment is unavailable; no eligible cycle is open. Full withdrawal remains available.",
        );
      if (
        input.targetCycleId !== assignedCycle.id ||
        input.expectedAgreementVersionId !== assignedCycle.agreement_version_id
      )
        return fail(
          "maturity_terms_changed",
          `The reinvestment cycle or its agreement is not the one given. ${READ_INVESTMENT_AGAIN}`,
        );
      if (
        input.expectedReturnBasis !== card.returnBasis ||
        (card.returnBasis === "actual" &&
          input.expectedActualReturnBps !== returns.actualReturnBps)
      )
        return fail(
          "maturity_amounts_changed",
          `The return for this investment is not the one given. ${READ_INVESTMENT_AGAIN}`,
        );
      const version = await getPublishedAgreementVersion(
        card.db,
        assignedCycle.agreement_version_id,
      );
      if (!version)
        return fail(
          "agreement_unavailable",
          "The reinvestment cycle has no approved agreement to accept. Full withdrawal remains available.",
        );

      const principalUgx = Number(investment.principal_ugx);
      const custom = input.choice === "withdraw_roi_reinvest_principal";
      if (custom) {
        const message = customWithdrawalError(
          input.requestedWithdrawalUgx ?? "",
          principalUgx + returns.profitUgx,
          card.limitUgx,
        );
        if (message) return fail("withdrawal_amount_invalid", message);
      }
      const split = maturitySplits(
        principalUgx,
        returns.profitUgx,
        input.choice,
        custom ? Number(input.requestedWithdrawalUgx) : undefined,
      );

      let payoutLine = "";
      if (involvesPayout(input.choice)) {
        if (input.destinationConfirmed !== "yes")
          return fail(
            "destination_not_confirmed",
            "Confirm the payout destination before submitting.",
          );
        let destination: string;
        if (input.payoutDestinationId) {
          const saved = card.destinations.find(
            (candidate) => candidate.id === input.payoutDestinationId,
          );
          if (!saved)
            return fail(
              "destination_unavailable",
              "The selected payout destination is not available.",
            );
          destination = `${channelLabel(saved.channel)} · ${saved.provider_label} · ${saved.account_name} · •••• ${saved.account_last_four ?? "****"} (saved destination)`;
        } else {
          if (
            !input.channel ||
            !input.providerLabel ||
            !input.accountName ||
            !input.accountReference
          )
            return fail(
              "destination_incomplete",
              "Enter a complete bank or mobile money destination and confirm it.",
            );
          destination = `${channelLabel(input.channel)} · ${input.providerLabel} · ${input.accountName} · account ending ${input.accountReference.slice(-4)} (new destination, saved for future use)`;
        }
        payoutLine = `\nPayout: ${ugx(split.payoutUgx)} to ${destination}.`;
      }

      const basisText = `actual return ${formatBpsPercent(returns.actualReturnBps)}, ${ugx(returns.profitUgx)}`;
      const summary =
        `Record a maturity choice in ${ctx.profile.legal_name}'s name for the matured investment in ${investmentCycleTitle(card.sourceCycle?.name)} (principal ${ugx(principalUgx)}; ${basisText}).` +
        `\n\nChoice: ${maturityChoiceLabel(input.choice)}.` +
        payoutLine +
        `\nReinvestment: ${ugx(split.reinvestUgx)} into ${investmentCycleTitle(assignedCycle.name)}, maturing ${assignedCycle.maturity_date}.` +
        `\n\nThis accepts the agreement "${version.title}" (version ${version.version}, content hash ${version.content_hash}) for the reinvested amount. It is a legally significant acceptance.` +
        (instruction
          ? `\n\nIt replaces the choice recorded now: ${maturityChoiceLabel(instruction.choice)} (payout ${ugx(instruction.projected_payout_ugx)}, reinvestment ${ugx(instruction.projected_reinvest_ugx)}).`
          : "\n\nNo choice is recorded for this investment yet.") +
        (input.choice === "reinvest_all"
          ? "\nThis is final: the reinvestment becomes active at once and cannot be changed or withdrawn until it matures. If a check fails (for example, the cycle is full), nothing is reinvested and our team reviews the choice."
          : "\nThe choice can be revised until our team begins processing.");
      return ok("Preview.", {
        summary,
        revision: createHash("sha256")
          .update(
            JSON.stringify({
              instruction,
              cycle: assignedCycle.id,
              agreement: `${version.id}:${version.content_hash}`,
              basis: card.returnBasis,
              actualReturnBps: returns.actualReturnBps,
              principal: investment.principal_ugx,
            }),
          )
          .digest("hex"),
        expectedState: {
          id: instruction?.id ?? null,
          revision_count: instruction?.revision_count ?? null,
          updated_at: instruction?.updated_at ?? null,
        },
      });
    },
    handler: (ctx, input, call) =>
      submitMaturityInstruction(ctx, input, call.confirmedState),
  }),

  defineTool(meta.partnerConfirmMaturityAmounts, {
    // Not critical by the owner's decision: it records no agreement
    // acceptance. The database function takes the caller's id and refuses an
    // instruction that is not theirs.
    handler: (ctx, input) => confirmMaturityAmounts(ctx, input),
  }),

  // -------------------------------------------------------------------------
  // Administrator
  // -------------------------------------------------------------------------

  defineTool(meta.adminListMaturityInstructions, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const limit = pageLimit(input);
      const db = ctx.db;
      const tab = input.tab ?? "withdrawals";
      // One row more than the page, to know whether another page follows.
      const { items, count, error } = await listMaturityInstructions(db, {
        tab,
        from: offset,
        to: offset + limit,
      });
      if (error)
        return fail(
          "maturity_instructions_unavailable",
          "Unable to load maturity instructions.",
          { retryable: true },
        );
      const page = offsetPage(items, limit, offset);
      const heldReason = await getMaturityHeldReasons(db, page.items);
      return ok(
        count === 1
          ? "1 instruction in this view."
          : `${count} instructions in this view.`,
        {
          tab,
          total: count,
          items: page.items.map((item) =>
            instructionView(item, heldReason(item.id)),
          ),
          next_cursor: page.next_cursor,
        },
      );
    },
  }),

  defineTool(meta.adminPreviewMaturityFulfillment, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const { item, error } = await getAdminMaturityInstruction(
        db,
        input.instructionId,
      );
      if (error)
        return fail(
          "maturity_instructions_unavailable",
          "Unable to load maturity instructions.",
          { retryable: true },
        );
      if (!item) return fail("instruction_not_found", INSTRUCTION_NOT_FOUND);
      const heldReason = await getMaturityHeldReasons(db, [item]);
      const instruction = instructionView(item, heldReason(item.id));
      const facts = maturityInstructionFacts(item);
      if (!facts.canFulfill || !facts.source)
        return ok("This instruction cannot be fulfilled now.", {
          instruction,
          fulfillment: <Fulfillment>{
            available: false,
            reason: fulfillmentBlock(item),
          },
        });

      // As the fulfillment form works it out before its confirmation dialog.
      const { actualReturn } = facts;
      const roi =
        actualReturn.kind === "cycle"
          ? String(actualReturn.actualRoiUgx)
          : (input.actualRoiUgx ?? "");
      if (roi === "")
        return ok(
          "This cycle settles per investment. Call again with actualRoiUgx to see the amounts.",
          {
            instruction,
            fulfillment: <Fulfillment>{
              available: true,
              actual_return: { kind: "legacy" },
              needs: "actualRoiUgx",
            },
          },
        );
      const principalUgx = Number(facts.source.principal_ugx);
      const split = safeFulfilledSplits(
        principalUgx,
        Number(roi),
        item.choice,
        facts.customBasis,
      );
      if (!split)
        return ok(UNAVAILABLE_MATURITY_AMOUNTS, {
          instruction,
          fulfillment: <Fulfillment>{
            available: false,
            reason: UNAVAILABLE_MATURITY_AMOUNTS,
          },
        });
      const needsPayout = split.payoutUgx > 0;
      const proposes = requiresMaturityAmountConfirmation(
        principalUgx,
        Number(roi),
        facts.acceptedAmounts,
      );
      return ok(
        proposes
          ? "Fulfilling now sends these revised amounts to the partner for confirmation. It will not complete the payout or reinvestment."
          : "Fulfilling now records completion with these amounts. It does not send money.",
        {
          instruction,
          fulfillment: <Fulfillment>{
            available: true,
            actual_return:
              actualReturn.kind === "cycle"
                ? {
                    kind: "cycle",
                    actual_roi_ugx: actualReturn.actualRoiUgx,
                    actual_return_bps: actualReturn.actualReturnBps,
                  }
                : { kind: "legacy", actual_roi_ugx: Number(roi) },
            payout_ugx: split.payoutUgx,
            reinvest_ugx: split.reinvestUgx,
            reinvestment_cycle:
              split.reinvestUgx > 0
                ? (facts.target?.name ?? "Unavailable")
                : null,
            // With a payout, the form requires both before it submits.
            needs_payout_reference: needsPayout,
            needs_destination_verified: needsPayout,
            pass_to_fulfill: {
              instructionId: item.id,
              actualRoiUgx: roi,
              intent: proposes ? "propose" : "complete",
            },
          },
        },
      );
    },
  }),

  defineTool(meta.adminRevealPayoutDestination, {
    // The page's own rule: an instruction's saved destination is revealed to
    // an administrator unless the investment was reported paid. The page
    // decrypts on every view; here each reveal is a deliberate call and
    // leaves an audit event. The number is never kept in the call log.
    sensitiveResult: true,
    handler: async (ctx, input) => {
      const db = ctx.db;
      const { item, error } = await getAdminMaturityInstruction(
        db,
        input.instructionId,
      );
      if (error)
        return fail(
          "maturity_instructions_unavailable",
          "Unable to load maturity instructions.",
          { retryable: true },
        );
      if (!item) return fail("instruction_not_found", INSTRUCTION_NOT_FOUND);
      const facts = maturityInstructionFacts(item);
      if (facts.alreadyPaid || !facts.destinationRow)
        return fail(
          "payout_destination_unavailable",
          facts.alreadyPaid
            ? "This investment was reported paid. Its payout destination is not shown."
            : "This instruction has no payout destination. It can be given one with admin_save_maturity_payout_destination while it is still requested.",
        );
      await audit(
        withChannel(ctx, {
          actorId: ctx.userId,
          action: "maturity_instruction.payout_destination_revealed",
          entityType: "maturity_instruction",
          entityId: item.id,
          requestId: ctx.newRequestId(),
        }),
      );
      const destination = await revealDestination(facts.destinationRow);
      return ok(
        destination?.reference
          ? "Payout destination revealed. Use the account number only for this transfer."
          : "The account number could not be decrypted. Only its last four digits are available.",
        {
          instruction_id: item.id,
          channel: destination?.channel ?? null,
          provider_label: destination?.provider_label ?? null,
          account_name: destination?.account_name ?? null,
          account_reference: destination?.reference ?? null,
          account_last_four: destination?.account_last_four ?? null,
          verified_at: item.destination_verified_at,
        },
      );
    },
  }),

  defineTool(meta.adminSaveMaturityPayoutDestination, {
    handler: async (ctx, input) => {
      // The form refuses without two-factor before anything else; the
      // command relies on its caller for that.
      if (!(await ctx.mfa()))
        return fail(
          "mfa_required",
          "Complete administrator two-factor authentication first.",
        );
      return saveAdminPayoutDestination(ctx, input);
    },
  }),

  defineTool(meta.adminBeginMaturityProcessing, {
    handler: (ctx, input) => beginMaturityProcessing(ctx, input),
  }),

  defineTool(meta.adminFulfillMaturityInstruction, {
    handler: (ctx, input) =>
      fulfillMaturityInstruction(ctx, fromTypedConfirmation(input)),
  }),

  defineTool(meta.adminReopenMaturityInstruction, {
    handler: (ctx, input) => reopenMaturityInstruction(ctx, input),
  }),
];
