import "server-only";

import { randomUUID } from "node:crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { renderAgreementProjectedRate } from "@/lib/agreements/projected-rate";
import {
  previewCycleActualReturn,
  recordCycleActualReturn,
} from "@/lib/commands/cycle-returns";
import {
  completeOfflineReinvestment,
  recordOfflineReinvestment,
  revokeOfflineReinvestment,
} from "@/lib/commands/offline-reinvestment";
import { exportReport } from "@/lib/commands/reports";
import { fail, ok } from "@/lib/commands/result";
import {
  cursorOffset,
  invalidCursor,
  offsetPage,
  pageLimit,
  type PageInput,
} from "@/lib/mcp/pagination";
import { defineTool } from "@/lib/mcp/tool";
import {
  filterPartners,
  investmentStatusLabel,
  parsePartnerFilter,
  parsePartnerRef,
  type PartnerRef,
} from "@/lib/partner-portfolio";
import { loadPartnerListings, resolvePartner } from "@/lib/partners";
import {
  listPendingActivations,
  readySlipsByInvestment,
} from "@/lib/queries/activations";
import {
  listDepositPartners,
  loadDepositReview,
  recentBankDeposits,
} from "@/lib/queries/deposits";
import {
  listRegisterCycles,
  listRegisterInvestments,
} from "@/lib/queries/investment-register";
import {
  listOfflineAuthorizations,
  listOfflineCandidates,
  listOpenPortalCycles,
  OFFLINE_CANDIDATE_LIMIT,
  offlineReinvestmentTerms,
} from "@/lib/queries/offline-reinvestment";
import { loadPartnerPortfolio } from "@/lib/queries/partners";
import { loadReportFor, reportFigures } from "@/lib/queries/reports";
import {
  REPORT_VIEWS,
  reportTable,
  TREND_COLUMNS,
  viewRange,
  type PeriodMetrics,
} from "@/lib/report-metrics";
import { reportPeriod } from "@/lib/report-period";

import * as meta from "@/lib/mcp/tools/admin-money.meta";
import { fromTypedConfirmation } from "@/lib/mcp/tools/shared";

// Handlers of the ledger tools declared in admin-money.meta.ts: activations,
// deposits, the investment register, partners, offline reinvestment, cycle
// returns and reports. Every read calls the query the page itself calls and
// returns no more than the page shows.

const one = <T,>(value: T | T[] | null | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? null;

/** The page shows only the 25 most recent deposits; so does the tool. */
const RECENT_DEPOSITS = 25;

/** A CSV longer than this does not fit an answer once it is quoted as JSON. */
const EXPORT_MAX_CSV_CHARS = 60_000;

const INVALID_PERIOD =
  "Choose a valid start and end date through today in Kampala.";

/** A page of a list that is already whole in memory. */
function memoryPage<T>(rows: T[], input: PageInput) {
  const offset = cursorOffset(input.cursor);
  if (offset === null) return null;
  const limit = pageLimit(input);
  return {
    total: rows.length,
    ...offsetPage(rows.slice(offset, offset + limit + 1), limit, offset),
  };
}

function trendFigures(metrics: PeriodMetrics) {
  return Object.fromEntries(
    TREND_COLUMNS.map(({ key }) => [key, metrics[key]]),
  );
}

export const adminLedgerTools = [
  defineTool(meta.adminListPendingActivations, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const limit = pageLimit(input);
      const db = ctx.db;
      const { data, count, error } = await listPendingActivations(
        db,
        offset,
        offset + limit,
      );
      if (error)
        return fail(
          "activations_unavailable",
          "Unable to load investments awaiting activation",
          { retryable: true },
        );
      const page = offsetPage(data ?? [], limit, offset);
      const slips = await readySlipsByInvestment(
        db as unknown as SupabaseClient,
        page.items.map((item) => item.id),
      );
      return ok("Reservations awaiting activation.", {
        total: count ?? 0,
        items: page.items.map((item) => ({
          investment_id: item.id,
          partner_name: one(item.profiles)?.legal_name ?? "Partner",
          partner_email: one(item.profiles)?.email ?? null,
          account_name: one(item.investment_accounts)?.name ?? "Main Account",
          cycle_name: one(item.investment_cycles)?.name ?? "Unknown cycle",
          principal_ugx: Number(item.principal_ugx),
          requested_at: item.requested_at,
          maturity_date: item.maturity_date,
          status: investmentStatusLabel(item.status),
          is_test: item.is_test,
          deposit_slips: (slips.get(item.id) ?? []).map((slip) => ({
            id: slip.id,
            mime: slip.mime,
          })),
        })),
        next_cursor: page.next_cursor,
      });
    },
  }),

  defineTool(meta.adminListBankDeposits, {
    handler: async (ctx, input) => {
      const { data, error } = await recentBankDeposits(ctx.db).limit(
        RECENT_DEPOSITS,
      );
      if (error)
        return fail("deposits_unavailable", "Unable to load bank deposits.", {
          retryable: true,
        });
      const page = memoryPage(
        (data ?? []).map((item) => ({
          deposit_id: item.id,
          bank_reference: item.bank_reference,
          received_amount_ugx: Number(item.received_amount_ugx),
          received_date: item.received_date,
          received_at: item.received_at,
          partner_name: one(item.investor)?.legal_name ?? "Partner",
          cycle_name: one(item.investment_cycles)?.name ?? "Cycle",
          posted_at: item.posted_at,
          posted_by: one(item.poster)?.legal_name ?? "an administrator",
          authorized_on: item.authorized_on,
          authorization_method: item.authorization_method,
          evidence_reference: item.evidence_reference,
          allocation_count: item.allocation_count,
          is_test: item.is_test,
          allocations: [...(item.bank_receipts ?? [])]
            .sort((a, b) => (a.deposit_line ?? 0) - (b.deposit_line ?? 0))
            .map((line) => ({
              investment_id: line.investment_id,
              amount_ugx: Number(line.received_amount_ugx),
              account_name:
                one(one(line.investments)?.investment_accounts)?.name ??
                "Account",
              kind:
                line.allocation_kind === "offline_placement"
                  ? "offline_placement"
                  : "reservation",
            })),
        })),
        input,
      );
      if (!page) return invalidCursor();
      return ok("The most recent bank deposits.", page);
    },
  }),

  defineTool(meta.adminReviewDeposit, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const { data: partners, error } = await listDepositPartners(db);
      if (error)
        return fail("deposits_unavailable", "Unable to load bank deposits.", {
          retryable: true,
        });
      const partner = partners?.find((item) => item.id === input.partnerId);
      if (!partner)
        return fail(
          "partner_unavailable",
          "That is not an active partner. Find the partner's profile id with admin_search_partners.",
        );
      const review = await loadDepositReview(db, partner.id, input.paidDate);
      if (review.status === "future")
        return fail(
          "payment_date_in_future",
          "The payment date cannot be in the future.",
        );
      if (review.status === "several_cycles")
        return fail(
          "several_cycles",
          "More than one cycle covers this payment date. Ask staff to reconcile the cycle boundaries first.",
        );
      if (review.status === "no_cycle")
        return fail(
          "no_cycle",
          "No investment cycle covers this payment date.",
        );
      const { cycle, agreement } = review;
      return ok(
        agreement
          ? "Deposit review. New placements record that the partner accepted this agreement offline; no electronic acceptance or agreement PDF is created for them."
          : "This cycle has no approved, published agreement. Ask staff to review it before allocating.",
        {
          can_allocate: agreement !== null,
          partner: {
            id: partner.id,
            legal_name: partner.legal_name,
            email: partner.email,
            is_test: partner.is_test,
          },
          received_date: input.paidDate,
          cycle: {
            id: cycle.id,
            name: cycle.name,
            status: cycle.status,
            closed: review.closed,
            opens_at: cycle.opens_at,
            closes_at: cycle.closes_at,
            maturity_date: cycle.maturity_date,
            capacity_ugx: Number(cycle.capacity_ugx ?? 0),
            capacity_used_ugx: review.cycleUsedUgx,
          },
          partner_limit_ugx: review.partnerLimitUgx,
          partner_in_cycle_ugx: review.partnerInCycleUgx,
          // What admin_allocate_bank_deposit must be given back. The request
          // id is new for each review, as it is for each rendered form.
          ...(agreement
            ? {
                requestId: randomUUID(),
                investorId: partner.id,
                cycleId: cycle.id,
                agreementHash: agreement.content_hash,
                agreement: {
                  version: agreement.version,
                  title: agreement.title,
                  text: renderAgreementProjectedRate(
                    agreement.template_markdown,
                    cycle.projected_return_bps,
                  ),
                },
                accounts: review.accounts,
                reservations: review.reservations.map((item) => ({
                  investment_id: item.id,
                  account_id: item.accountId,
                  account_name: item.accountName,
                  amount_ugx: item.amount,
                  requested_at: item.requestedAt,
                })),
              }
            : {}),
        },
      );
    },
  }),

  defineTool(meta.adminListInvestments, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const limit = pageLimit(input);
      const db = ctx.db;
      const invalidFilter = () =>
        fail(
          "invalid_filter",
          "Select a valid partner and cycle to view investments.",
        );
      const partnerRef = input.partner
        ? parsePartnerFilter(input.partner)
        : null;
      if (input.partner && !partnerRef) return invalidFilter();
      const [{ data: cycles, error: cyclesError }, resolution] =
        await Promise.all([
          listRegisterCycles(db),
          partnerRef ? resolvePartner(db, partnerRef) : null,
        ]);
      if (cyclesError)
        return fail(
          "investments_unavailable",
          "Unable to load investment filters",
          { retryable: true },
        );
      // A claimed imported identity filters to the profile that owns its records.
      const selectedPartner =
        resolution?.status === "claimed"
          ? await resolvePartner(db, resolution.profile)
          : resolution;
      const selected =
        selectedPartner?.status === "found" ? selectedPartner.partner : null;
      if (
        (input.partner && !selected) ||
        (input.cycleId &&
          !(cycles ?? []).some((option) => option.id === input.cycleId))
      )
        return invalidFilter();
      const { data, count, error } = await listRegisterInvestments(
        db,
        { partner: selected, cycleId: input.cycleId ?? "" },
        offset,
        offset + limit,
      );
      if (error)
        return fail("investments_unavailable", "Unable to load investments", {
          retryable: true,
        });
      const page = offsetPage(data ?? [], limit, offset);
      return ok("Investment records.", {
        total: count ?? 0,
        partner: selected ? { ref: selected.ref, name: selected.name } : null,
        items: page.items.map((item) => {
          const profile = one(item.profiles);
          const identity = one(item.legacy_partner_identities);
          const receipt = one(item.investment_receipts);
          const owner: PartnerRef | null = item.investor_id
            ? { kind: "profile", id: item.investor_id }
            : identity?.profile_id
              ? { kind: "profile", id: identity.profile_id }
              : item.legacy_partner_id
                ? { kind: "legacy", id: item.legacy_partner_id }
                : null;
          return {
            investment_id: item.id,
            owner,
            owner_name:
              profile?.legal_name ??
              identity?.canonical_name ??
              "Unclaimed partner",
            account_name: one(item.investment_accounts)?.name ?? "Unclaimed",
            cycle_id: item.cycle_id,
            cycle_name: one(item.investment_cycles)?.name ?? "Unknown cycle",
            units: item.units ?? 0,
            principal_ugx: Number(item.principal_ugx),
            projected_payout_ugx: Number(item.projected_value_ugx),
            reported_payout_ugx:
              item.reported_payout_ugx == null
                ? null
                : Number(item.reported_payout_ugx),
            requested_at: item.requested_at,
            maturity_date: item.maturity_date,
            record_origin: item.record_origin,
            status: investmentStatusLabel(item.status),
            receipt: receipt
              ? {
                  id: receipt.id,
                  receipt_number: receipt.receipt_number,
                  pdf_status: receipt.pdf_status,
                }
              : null,
          };
        }),
        next_cursor: page.next_cursor,
      });
    },
  }),

  defineTool(meta.adminSearchPartners, {
    handler: async (ctx, input) => {
      const listings = await loadPartnerListings(ctx.db);
      const query = (input.query ?? "").trim().slice(0, 80);
      const page = memoryPage(
        filterPartners(
          input.unclaimedOnly
            ? listings.filter((item) => item.ref.kind === "legacy")
            : listings,
          query,
        ).map((item) => ({
          ref: item.ref,
          name: item.name,
          email: item.email,
          additional_emails: item.additionalEmails,
          imported_names: item.importedNames.slice(0, 3),
          access:
            item.ref.kind === "profile"
              ? item.accessStatus
              : item.importAccepted
                ? "Unclaimed"
                : "Import not accepted",
          kyc_status: item.kycStatus,
          is_test: item.isTest,
          phone_hint: item.phoneHint,
        })),
        input,
      );
      if (!page) return invalidCursor();
      return ok("Partners.", page);
    },
  }),

  defineTool(meta.adminGetPartnerPortfolio, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const notFound = () =>
        fail(
          "partner_not_found",
          "No partner has that kind and id. Find partners with admin_search_partners.",
        );
      const ref = parsePartnerRef(input.kind, input.id);
      if (!ref) return notFound();
      const db = ctx.db;
      const first = await resolvePartner(db, ref);
      // The page sends a linked imported identity on to the account that owns
      // its records.
      const resolution =
        first.status === "claimed"
          ? await resolvePartner(db, first.profile)
          : first;
      if (resolution.status !== "found") return notFound();
      const partner = resolution.partner;
      const { records, summary, cycles } = await loadPartnerPortfolio(
        db,
        partner,
      );
      const status = input.status ?? "all";
      const cycle = cycles.find((item) => item.id === input.cycleId);
      const page = memoryPage(
        records
          .filter(
            (record) =>
              (status === "all" || record.state === status) &&
              (!cycle || record.cycleId === cycle.id),
          )
          .map((record) => ({
            investment_id: record.id,
            title: record.title,
            cycle_id: record.cycleId,
            cycle_name: record.cycleName,
            origin: record.originLabel,
            is_test: record.isTest,
            status: record.statusLabel,
            state: record.state,
            principal_ugx: record.principalUgx,
            value_ugx: record.valueUgx,
            value_basis: record.valueBasis,
            may_change_until_maturity: record.revisable,
            maturity_date: record.maturityDate,
            requested_at: record.requestedAt,
            settlement: record.settlement,
            receipt: record.receipt,
          })),
        input,
      );
      if (!page) return invalidCursor();
      return ok(`${partner.name}'s portfolio.`, {
        partner:
          partner.kind === "legacy"
            ? {
                ref: partner.ref,
                name: partner.name,
                email: partner.email,
                phone_hint: partner.phoneHint,
                import_accepted: partner.importAccepted,
                linked_to_login: false,
              }
            : {
                ref: partner.ref,
                name: partner.name,
                email: partner.email,
                additional_emails: partner.additionalEmails,
                access_status: partner.accessStatus,
                kyc_status: partner.kycStatus,
                is_test: partner.isTest,
                linked_imported_names: partner.linkedIdentities.map(
                  (identity) => identity.name,
                ),
                linked_to_login: true,
              },
        // Set when the id given was an imported identity already linked to
        // this account.
        resolved_from: first.status === "claimed" ? ref : null,
        totals: summary,
        cycles: cycles.map(({ id, name }) => ({ id, name })),
        // True when cycleId names no cycle of this portfolio: it was ignored.
        ignored_filter: Boolean(input.cycleId) && !cycle,
        ...page,
      });
    },
  }),

  defineTool(meta.adminListOfflineReinvestmentCandidates, {
    handler: async (ctx, input) => {
      const { data, error } = await listOfflineCandidates(ctx.db);
      if (error)
        return fail(
          "offline_reinvestments_unavailable",
          "Unable to load offline reinvestments.",
          { retryable: true },
        );
      const rows = data ?? [];
      const page = memoryPage(
        rows.map((item) => ({
          investment_id: item.id,
          partner_name:
            item.legacy_partner_identities?.canonical_name ??
            "Unknown partner",
          cycle_name: item.investment_cycles?.name ?? null,
          principal_ugx: Number(item.principal_ugx),
          maturity_date: item.maturity_date,
        })),
        input,
      );
      if (!page) return invalidCursor();
      return ok(
        "Unclaimed matured investments. An existing portal instruction or offline authorization is rejected by the database.",
        { ...page, truncated: rows.length >= OFFLINE_CANDIDATE_LIMIT },
      );
    },
  }),

  defineTool(meta.adminReviewOfflineReinvestment, {
    handler: async (ctx, input) => {
      const db = ctx.db;
      const [
        { data: candidates, error: candidateError },
        { data: cycles, error: cycleError },
      ] = await Promise.all([
        listOfflineCandidates(db),
        listOpenPortalCycles(db),
      ]);
      if (candidateError || cycleError)
        return fail(
          "offline_reinvestments_unavailable",
          "Unable to load offline reinvestments.",
          { retryable: true },
        );
      const selected = candidates?.find(
        (item) => item.id === input.investmentId,
      );
      if (!selected)
        return fail(
          "investment_unavailable",
          "That is not an unclaimed matured investment awaiting settlement. Choose one from admin_list_offline_reinvestment_candidates.",
        );
      const { cycle, agreement, amount, enrollmentOpen } =
        offlineReinvestmentTerms(selected, cycles);
      const source = {
        investment_id: selected.id,
        partner_name: selected.legacy_partner_identities?.canonical_name ?? null,
        cycle_name: selected.investment_cycles?.name ?? null,
        principal_ugx: Number(selected.principal_ugx),
        maturity_date: selected.maturity_date,
        // Null until the source cycle's actual return is recorded.
        full_reinvestment_ugx: amount,
      };
      if (
        !cycle ||
        !enrollmentOpen ||
        !agreement?.is_legally_approved ||
        !agreement.published_at ||
        !amount
      )
        return ok(
          "A destination cycle within its enrollment window, a published approved agreement, and the source actual return are required.",
          { can_record: false, source },
        );
      return ok("Offline reinvestment review.", {
        can_record: true,
        source,
        destination: {
          cycle_name: cycle.name,
          agreement_version: agreement.version,
          agreement_title: agreement.title,
          agreement_text: renderAgreementProjectedRate(
            agreement.template_markdown,
            cycle.projected_return_bps,
          ),
        },
        // What admin_record_offline_reinvestment must be given back.
        investmentId: selected.id,
        cycleId: cycle.id,
        agreementHash: agreement.content_hash,
        amount,
        targetMaturityDate: cycle.maturity_date,
        targetReturnBps: cycle.projected_return_bps,
      });
    },
  }),

  defineTool(meta.adminListOfflineAuthorizations, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const limit = pageLimit(input);
      const { data, error } = await listOfflineAuthorizations(
        ctx.db,
        offset,
        offset + limit,
      );
      if (error)
        return fail(
          "offline_reinvestments_unavailable",
          "Unable to load offline reinvestments.",
          { retryable: true },
        );
      const page = offsetPage(data ?? [], limit, offset);
      return ok("Offline reinvestment authorizations.", {
        items: page.items.map((item) => ({
          authorization_id: item.id,
          partner_name: item.legacy_partner_identities?.canonical_name ?? null,
          amount_ugx: Number(item.amount_ugx),
          status: item.status,
          destination_cycle: item.investment_cycles?.name ?? null,
          agreement_version: item.agreement_versions?.version ?? null,
          authorized_on: item.authorized_on,
          method: item.method,
          recorded_by: item.profiles?.legal_name ?? null,
          target_maturity_date: item.target_maturity_date,
          target_return_bps: item.target_return_bps,
          evidence_reference: item.evidence_reference,
          verification_notes: item.verification_notes,
          fulfilled_investment_id:
            item.status === "fulfilled" ? item.fulfilled_investment_id : null,
          revocation_reason:
            item.status === "revoked" ? item.revocation_reason : null,
        })),
        next_cursor: page.next_cursor,
      });
    },
  }),

  defineTool(meta.adminRecordOfflineReinvestment, {
    handler: (ctx, input) => recordOfflineReinvestment(ctx, input),
  }),

  defineTool(meta.adminCompleteOfflineReinvestment, {
    handler: (ctx, input) =>
      completeOfflineReinvestment(ctx, fromTypedConfirmation(input)),
  }),

  defineTool(meta.adminRevokeOfflineReinvestment, {
    handler: (ctx, input) => revokeOfflineReinvestment(ctx, input),
  }),

  defineTool(meta.adminPreviewCycleActualReturn, {
    handler: async (ctx, input) => {
      const result = await previewCycleActualReturn(ctx, input);
      if (!result.ok) return result;
      // A request id of its own for the save, as each rendered preview has:
      // not this read's id, so the saved audit row belongs to the save.
      return ok(result.message, { ...result.data, requestId: randomUUID() });
    },
  }),

  defineTool(meta.adminRecordCycleActualReturn, {
    handler: async (ctx, input, call) => {
      const result = await recordCycleActualReturn(ctx, input);
      if (!result.ok) return result;
      // The database treats a requestId it has seen for this cycle as the
      // same save and applies nothing. With another rate that is not a save
      // of this rate: say so instead of answering "saved".
      const earlier = result.data.replayedActualReturnBps;
      if (earlier !== null && earlier !== input.actualReturnBps)
        return fail(
          "request_id_already_used",
          `This requestId already saved an actual return of ${earlier} basis points for this cycle, so nothing was changed. Run admin_preview_cycle_actual_return again and send the values it returns, including its new requestId.`,
        );
      // The database function writes its audit row under the preview's
      // request id. Record it against the call, so the row is shown as made
      // by the agent.
      if (earlier === null && !result.data.unchanged)
        call.linkRequestId(input.requestId);
      return result;
    },
  }),

  defineTool(meta.adminReportGet, {
    handler: async (ctx, input) => {
      const period = reportPeriod({ from: input.from, to: input.to });
      if (period.invalid) return fail("invalid_period", INVALID_PERIOD);
      const data = await loadReportFor(ctx.db, period);
      const { now, before, trend, cashRecordsMissing, cashComparable } =
        reportFigures(data, period);
      return ok("Investment activity report. Kampala time.", {
        period: { from: period.from, to: period.to },
        previous_period: { from: period.previousFrom, to: period.previousTo },
        current: now,
        previous: {
          principal: before.principal,
          count: before.count,
          applications: before.applications,
          origin: before.origin,
          medianPlacement: before.medianPlacement,
          newPartners: before.newPartners,
          activePartners: before.activePartners,
          inactivePartners: before.inactivePartners,
          activeInvestments: before.activeInvestments,
          activePrincipal: before.activePrincipal,
          // Cash figures are compared only when cash records cover the whole
          // comparison period.
          cash: cashComparable
            ? {
                newCash: before.newCash,
                withdrawn: before.withdrawn,
                reinvested: before.reinvested,
                retention: before.retention,
              }
            : null,
        },
        cash_records_from: data.cashRecordsFrom ?? null,
        cash_note: cashRecordsMissing
          ? data.cashRecordsFrom
            ? "Earlier cash movements are not in the portal, so these totals leave them out."
            : "No cash movements have been recorded in the portal yet."
          : cashComparable
            ? null
            : "Cash records begin during the comparison period, so cash figures and retention are shown without a comparison.",
        last_12_months: trend.map((month) => ({
          from: month.from,
          to: month.to,
          to_date: month.partial,
          figures: trendFigures(month.metrics),
          month_before: month.previous ? trendFigures(month.previous) : null,
        })),
      });
    },
  }),

  defineTool(meta.adminReportDetailsList, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const period = reportPeriod({ from: input.from, to: input.to });
      if (period.invalid) return fail("invalid_period", INVALID_PERIOD);
      const table = reportTable(
        await loadReportFor(ctx.db, period),
        input.view,
        period.from,
        period.to,
        period.today,
      );
      const page = memoryPage(table.rows, input);
      if (!page) return invalidCursor();
      return ok(`${REPORT_VIEWS[input.view]}. Kampala time.`, {
        view: input.view,
        ...viewRange(input.view, period),
        columns: table.columns,
        ...page,
      });
    },
  }),

  defineTool(meta.adminReportExport, {
    handler: async (ctx, input) => {
      const period = reportPeriod({ from: input.from, to: input.to });
      if (period.invalid) return fail("invalid_period", INVALID_PERIOD);
      return exportReport(ctx, {
        view: input.view,
        period,
        maxCsvChars: EXPORT_MAX_CSV_CHARS,
      });
    },
  }),
];
