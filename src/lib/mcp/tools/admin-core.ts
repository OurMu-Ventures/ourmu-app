import "server-only";

import { createHash } from "node:crypto";

import {
  AGREEMENT_TEMPLATE,
  AGREEMENT_TITLE,
  LEGAL_CONTENT_VERSION,
} from "@/content/legal";
import {
  acceptPartnerImport,
  claimLegacyPartner,
  createAgreementVersion,
  createCycle,
  cycleInput,
  cycleValidationMessage,
  reconcileJobDelivery,
  releasePartnerPortalWelcomeCampaign,
  resolveClosure,
  resolveMaturityCcReview,
  retryJob,
  saveBankInstructions,
  saveMaturityEmailSettings,
  sendPartnerPortalWelcomeTest,
  setCycleStatus,
  updateCycle,
} from "@/lib/commands/admin";
import { processWelcomeCampaignBatch } from "@/lib/commands/announcements";
import type { AdminCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { getPublicEnv } from "@/lib/env";
import { dateTime, ugx } from "@/lib/format";
import type { JobDispatchHealth } from "@/lib/job-health";
import {
  cursorOffset,
  invalidCursor,
  offsetPage,
  pageLimit,
  type PageInput,
} from "@/lib/mcp/pagination";
import { defineTool } from "@/lib/mcp/tool";
import {
  closureRequesterName,
  getAdminOverview,
  listPendingClosureRequests,
  overviewFigures,
} from "@/lib/queries/admin-overview";
import { getWelcomeCampaignStatus } from "@/lib/queries/announcements";
import {
  agentCallsForEvents,
  listRecentAuditEvents,
} from "@/lib/queries/audit";
import {
  getCycles,
  NEXT_CYCLE_STATUS,
  recordingStatus,
} from "@/lib/queries/cycles";
import {
  getImportBatch,
  listImportBatches,
  listLegacyMonthlySummaries,
} from "@/lib/queries/imports";
import {
  getJobActionState,
  getJobDiagnostics,
  getVisibleJobs,
  jobActions,
} from "@/lib/queries/jobs";
import { getNewsletterReadingReport } from "@/lib/queries/newsletter-analytics";
import {
  getNewsletterWithText,
  listNewsletterSummaries,
} from "@/lib/queries/newsletters";
import { getActiveBankInstructions, getAdminSettings } from "@/lib/queries/settings";

import * as meta from "@/lib/mcp/tools/admin-core.meta";
import { fromTypedConfirmation } from "@/lib/mcp/tools/shared";

type BankDetails = {
  bank_name: string;
  account_name: string;
  account_number: string;
  branch: string | null;
  swift_code: string | null;
  instructions: string;
};

function describeBank(details: BankDetails) {
  return [
    `${details.bank_name} · ${details.account_name} · ${details.account_number}`,
    details.branch ? `Branch: ${details.branch}` : null,
    details.swift_code ? `SWIFT: ${details.swift_code}` : null,
    `Instructions: ${details.instructions}`,
  ]
    .filter(Boolean)
    .join("\n");
}

// The confirmation email has room for 4,000 characters. The new details must
// be shown whole, so only the current ones are shortened when they are long.
const CURRENT_DETAILS_MAX_CHARS = 1000;

function shortened(text: string, max: number) {
  return text.length <= max
    ? text
    : `${text.slice(0, max).trimEnd()}… (shortened; the portal shows the full current details)`;
}

/**
 * One page of rows the page itself loads whole (a short list, or the newest
 * 250). Returns the failure for a cursor this server did not issue.
 */
function pageOfRows<T>(rows: T[], input: PageInput) {
  const offset = cursorOffset(input.cursor);
  if (offset === null) return invalidCursor();
  const limit = pageLimit(input);
  return offsetPage(rows.slice(offset, offset + limit + 1), limit, offset);
}

function counted(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}.`;
}

/** Cycles as the cycles page shows them. */
async function cyclesFor(
  ctx: AdminCtx,
  options: Parameters<typeof getCycles>[2],
) {
  const { cycles, cyclesError, states, recorderName } = await getCycles(
    ctx.db,
    { adminId: ctx.userId, adminAal2: await ctx.mfa() },
    options,
  );
  if (cyclesError || !cycles) return null;
  return cycles.map((cycle) => {
    const state = states.get(cycle.id);
    const next = NEXT_CYCLE_STATUS[cycle.status as keyof typeof NEXT_CYCLE_STATUS];
    return {
      id: cycle.id,
      name: cycle.name,
      status: cycle.status,
      opens_at: cycle.opens_at,
      closes_at: cycle.closes_at,
      maturity_date: cycle.maturity_date,
      capacity_ugx: cycle.capacity_ugx,
      capacity_units: cycle.capacity_units,
      projected_return_bps: cycle.projected_return_bps,
      actual_return_bps: cycle.actual_return_bps,
      next_status: next ? next[0] : null,
      editable: cycle.status === "draft" && cycle.record_origin === "portal",
      actual_return: state
        ? {
            required: state.required,
            can_record: state.can_record,
            recording_status: recordingStatus(
              state,
              cycle.actual_return_late_entry,
            ),
            recorded_at: cycle.actual_return_recorded_at,
            recorded_by: cycle.actual_return_recorded_at
              ? recorderName(cycle.actual_return_recorded_by)
              : null,
            investment_count: state.investment_count,
            principal_ugx: state.principal_ugx,
            projected_profit_ugx: state.projected_profit_ugx,
            actual_profit_ugx: state.actual_profit_ugx,
            total_value_ugx:
              state.actual_profit_ugx != null ? state.total_value_ugx : null,
          }
        : null,
    };
  });
}

const cyclesUnavailable = () =>
  fail("cycles_unavailable", "Investment cycles are unavailable.", {
    retryable: true,
  });

/** The parts of the worker health the jobs page shows. */
function shownHealth(health: JobDispatchHealth) {
  const { dispatcher, pgNet } = health;
  // The outcome belongs to the last scored request: while the latest dispatch
  // awaits its response, that is the one before it.
  const awaitingResponse = pgNet.outstandingRequestId !== null;
  return {
    status: health.status,
    problems: health.problems.map(({ code, detail }) => ({ code, detail })),
    warnings: health.warnings.map(({ code, detail }) => ({ code, detail })),
    dispatcher: {
      configured: dispatcher.configured,
      scheduled: dispatcher.scheduled,
      last_tick_age_sec: dispatcher.lastTickAgeSec,
      last_reason: dispatcher.lastReason,
      last_dispatch_at: dispatcher.lastDispatchAt,
      awaiting_response: awaitingResponse,
      last_outcome: awaitingResponse ? null : dispatcher.lastOutcome,
      last_http_status: awaitingResponse ? null : dispatcher.lastHttpStatus,
      consecutive_failures: dispatcher.consecutiveFailures,
      no_progress_until: dispatcher.noProgressUntil,
    },
    pg_net: {
      worker_running: pgNet.workerRunning,
      queue_depth: pgNet.queueDepth,
    },
    email_hold: health.queue.emailHold
      ? {
          code: health.queue.emailHold.code,
          until: health.queue.emailHold.until,
          held_count: health.queue.emailHold.heldCount,
        }
      : null,
    dead_24h: health.jobs.dead24h,
    dropped_24h: health.jobs.dropped24h,
    open_reconciliation: health.jobs.openReconciliation,
    last_maintenance_at: health.maintenance.lastCompletedAt,
  };
}

export const adminCoreTools = [
  // --- Overview -------------------------------------------------------------

  defineTool(meta.adminOverviewGet, {
    handler: async (ctx) => {
      const adminAal2 = await ctx.mfa();
      const overview = await getAdminOverview(ctx.db, () => ({
        adminId: ctx.userId,
        adminAal2,
      }));
      if (overview.oldestPendingError)
        return fail(
          "overview_unavailable",
          "Unable to load the oldest pending reservation",
          { retryable: true },
        );
      const figures = overviewFigures(overview, Date.now());
      return ok("Operations overview.", {
        actual_return_required: overview.returnsRequired.map((cycle) => ({
          cycle_id: cycle.id,
          name: cycle.name,
        })),
        pending_applications: overview.pending ?? 0,
        awaiting_activation: overview.awaitingActivation ?? 0,
        oldest_pending_reservation: {
          hours: figures.oldestPendingHours,
          age: figures.oldestPendingAge,
          follow_up_due:
            figures.oldestPendingHours !== null &&
            figures.oldestPendingHours >= 72,
        },
        active_investments: overview.active ?? 0,
        failed_jobs: overview.failed ?? 0,
        open_cycle: overview.cycle
          ? {
              cycle_id: overview.cycle.id,
              name: overview.cycle.name,
              units_used: figures.used,
              capacity_units: overview.cycle.capacity_units ?? 0,
            }
          : null,
        reserved_active_principal_ugx: figures.reservedActivePrincipalUgx,
        pending_closure_requests: overview.closuresError
          ? null
          : (overview.closures ?? []).length,
      });
    },
  }),

  defineTool(meta.adminClosureRequestsList, {
    handler: async (ctx, input) => {
      const { data, error } = await listPendingClosureRequests(ctx.db);
      if (error)
        return fail(
          "closure_requests_unavailable",
          "Closure requests could not be loaded. Try again.",
          { retryable: true },
        );
      const page = pageOfRows(
        (data ?? []).map((item) => ({
          closure_id: item.id,
          partner_name: closureRequesterName(item.profiles) ?? null,
          reason: item.reason || null,
        })),
        input,
      );
      if ("ok" in page) return page;
      return ok(
        counted((data ?? []).length, "pending closure request", "pending closure requests"),
        page,
      );
    },
  }),

  defineTool(meta.adminClosureResolve, {
    handler: (ctx, input) => resolveClosure(ctx, input),
  }),

  defineTool(meta.adminNewsletterReadingReport, {
    handler: async (ctx, input): Promise<CommandResult<unknown>> => {
      const issues = await getNewsletterReadingReport(ctx.db);
      if (!issues)
        return fail(
          "reading_report_unavailable",
          "Reading analytics are temporarily unavailable.",
          { retryable: true },
        );
      const summary = (issue: (typeof issues)[number]) => ({
        slug: issue.slug,
        title: issue.title,
        active_partners: issue.audience,
        unique_readers: issue.readers,
        opens: issue.opens,
        reached_end: issue.reachedEnd,
      });
      if (input.slug === undefined) {
        const page = pageOfRows(issues.map(summary), input);
        if ("ok" in page) return page;
        return ok(counted(issues.length, "published newsletter", "published newsletters"), page);
      }
      const issue = issues.find((item) => item.slug === input.slug);
      if (!issue)
        return fail(
          "newsletter_not_found",
          "There is no published newsletter with that slug. Call this tool without slug to see the issues.",
        );
      const page = pageOfRows(
        issue.partners.map((partner) => ({
          partner_name: partner.legal_name,
          status: partner.reached_end_at
            ? "Reached the end"
            : partner.opens > 0
              ? "Opened"
              : "Not opened",
          opens: partner.opens,
          last_opened_at: partner.last_opened_at,
        })),
        input,
      );
      if ("ok" in page) return page;
      return ok(`Reading status for ${issue.title}.`, {
        issue: summary(issue),
        ...page,
      });
    },
  }),

  // --- Cycles and agreements ------------------------------------------------

  defineTool(meta.adminCyclesList, {
    handler: async (ctx, input) => {
      const offset = cursorOffset(input.cursor);
      if (offset === null) return invalidCursor();
      const limit = pageLimit(input);
      const cycles = await cyclesFor(ctx, {
        status: input.status,
        range: { from: offset, to: offset + limit },
      });
      if (!cycles) return cyclesUnavailable();
      const page = offsetPage(cycles, limit, offset);
      return ok(counted(page.items.length, "cycle", "cycles"), page);
    },
  }),

  defineTool(meta.adminCycleGet, {
    handler: async (ctx, input) => {
      const cycles = await cyclesFor(ctx, { cycleId: input.cycleId });
      if (!cycles) return cyclesUnavailable();
      if (!cycles.length) return fail("cycle_not_found", "Cycle not found.");
      return ok(`Cycle ${cycles[0].name}.`, { cycle: cycles[0] });
    },
  }),

  defineTool(meta.adminCycleCreate, {
    handler: async (ctx, input) => {
      // The same cross-field date rules the form applies.
      const parsed = cycleInput.safeParse(input);
      if (!parsed.success)
        return fail("invalid_input", cycleValidationMessage(parsed.error));
      return createCycle(ctx, parsed.data);
    },
  }),

  defineTool(meta.adminCycleUpdate, {
    handler: async (ctx, input) => {
      const { cycleId, ...fields } = input;
      const parsed = cycleInput.safeParse(fields);
      if (!parsed.success)
        return fail("invalid_input", cycleValidationMessage(parsed.error));
      // The page offers the edit form only on a draft created in the portal.
      const cycles = await cyclesFor(ctx, { cycleId });
      if (!cycles) return cyclesUnavailable();
      if (!cycles[0]?.editable)
        return fail(
          "cycle_not_draft",
          "Only a valid draft cycle can be edited.",
        );
      return updateCycle(ctx, { ...parsed.data, cycleId });
    },
  }),

  defineTool(meta.adminCycleSetStatus, {
    handler: (ctx, input) => setCycleStatus(ctx, input),
  }),

  defineTool(meta.adminAgreementTemplateGet, {
    handler: async () =>
      ok("The agreement text the publish form offers.", {
        version: LEGAL_CONTENT_VERSION,
        title: AGREEMENT_TITLE,
        template: AGREEMENT_TEMPLATE,
      }),
  }),

  defineTool(meta.adminAgreementVersionPublish, {
    handler: (ctx, input) => createAgreementVersion(ctx, input),
  }),

  // --- Settings -------------------------------------------------------------

  defineTool(meta.adminSettingsGet, {
    handler: async (ctx) => {
      const settings = await getAdminSettings(ctx.db);
      return ok("Portal settings.", {
        bank_instructions: settings.bankInstructions,
        maturity_email: settings.maturityEmailSettings
          ? {
              contacts: settings.maturityEmailSettings.contacts,
              enabled: settings.maturityEmailSettings.enabled,
            }
          : null,
      });
    },
  }),

  defineTool(meta.adminBankInstructionsSet, {
    // The summary shows the current details next to the new ones. The
    // revision is a hash of the current details, so if another administrator
    // changes them before the code is used, the code is refused.
    preview: async (ctx, input) => {
      const current = await getActiveBankInstructions(ctx.db);
      const next = describeBank({
        bank_name: input.bankName,
        account_name: input.accountName,
        account_number: input.accountNumber,
        branch: input.branch || null,
        swift_code: input.swiftCode || null,
        instructions: input.instructions,
      });
      return ok("Preview.", {
        summary: `Replace the receiving bank instructions shown to every partner.\n\nNow:\n${current ? shortened(describeBank(current), CURRENT_DETAILS_MAX_CHARS) : "None set."}\n\nNew:\n${next}`,
        revision: createHash("sha256")
          .update(JSON.stringify(current ?? null))
          .digest("hex"),
        expectedState: {
          id: current?.id ?? null,
          updated_at: current?.updated_at ?? null,
        },
      });
    },
    handler: (ctx, input, call) =>
      saveBankInstructions(ctx, input, call.confirmedState),
  }),

  defineTool(meta.adminMaturityEmailSettingsSet, {
    handler: (ctx, input) => saveMaturityEmailSettings(ctx, input),
  }),

  // --- Jobs -----------------------------------------------------------------

  defineTool(meta.adminJobsList, {
    handler: async (ctx, input) => {
      const { jobsError, visibleJobs } = await getVisibleJobs(ctx.db);
      if (jobsError)
        return fail("jobs_unavailable", "Jobs are unavailable.", {
          retryable: true,
        });
      const rows = visibleJobs
        .map((job) => {
          const offered = jobActions(job);
          return {
            id: job.id,
            created_at: job.created_at,
            kind: job.kind,
            entity_type: job.entity_type,
            entity_id: job.entity_id,
            status: job.status,
            attempts: job.attempts,
            max_attempts: job.max_attempts,
            last_error_code: job.last_error_code,
            // "Next check": when a deferred or failed job is tried again.
            next_check_at:
              (job.status === "pending" && offered.retry) ||
              job.status === "failed"
                ? job.available_at
                : null,
            cc_review_required: job.cc_review_required,
            provider_message_id: job.provider_message_id,
            actions: [
              ...(offered.resolveCcReview ? ["admin_job_resolve_cc_review"] : []),
              ...(offered.reconcileDelivery ? ["admin_job_reconcile_delivery"] : []),
              ...(offered.retry ? ["admin_job_retry"] : []),
            ],
          };
        })
        .filter(
          (job) =>
            (input.status === undefined || job.status === input.status) &&
            (input.needsAction !== true || job.actions.length > 0),
        );
      const page = pageOfRows(rows, input);
      if ("ok" in page) return page;
      return ok(counted(rows.length, "job", "jobs"), page);
    },
  }),

  defineTool(meta.adminJobHealthGet, {
    handler: async (ctx) => {
      const { health, runs } = await getJobDiagnostics(ctx.db);
      return ok(
        health
          ? `Worker trigger status: ${health.status}.`
          : "Worker trigger health is unavailable.",
        {
          // null when it could not be read, as the page says "unavailable".
          health: health ? shownHealth(health) : null,
          recent_runs: runs
            ? runs.map((run) => ({
                started_at: run.started_at,
                finished_at: run.finished_at,
                route: run.route,
                trigger: run.trigger,
                claimed: run.claimed,
                succeeded: run.succeeded,
                failed: run.failed,
                deferred: run.deferred,
                unclaimable: run.unclaimable,
                stop_reason: run.stop_reason,
                ok: run.ok,
                error_code: run.error_code,
                maintenance_status: run.maintenance_status,
              }))
            : null,
        },
      );
    },
  }),

  defineTool(meta.adminJobRetry, {
    handler: async (ctx, input) => {
      // The page shows the reconcile buttons, not Retry, on such a job: a
      // retry would bounce straight back without settling the delivery.
      const job = await getJobActionState(ctx.db, input.jobId);
      if (job && jobActions(job).reconcileDelivery)
        return fail(
          "job_needs_reconciliation",
          "This email's delivery is unknown, so it cannot simply be retried. Use admin_job_reconcile_delivery after the administrator has checked the email provider.",
        );
      return retryJob(ctx, input);
    },
  }),

  defineTool(meta.adminJobReconcileDelivery, {
    handler: (ctx, input) => reconcileJobDelivery(ctx, input),
  }),

  defineTool(meta.adminJobResolveCcReview, {
    handler: (ctx, input) => resolveMaturityCcReview(ctx, input),
  }),

  // --- Announcements --------------------------------------------------------

  defineTool(meta.adminAnnouncementStatusGet, {
    handler: async (ctx) => {
      let status: Awaited<ReturnType<typeof getWelcomeCampaignStatus>>;
      try {
        status = await getWelcomeCampaignStatus(ctx.db);
      } catch {
        return fail(
          "campaign_status_unavailable",
          "The campaign audience could not be read. Try again.",
          { retryable: true },
        );
      }
      const { audience, campaign, statuses, complete } = status;
      const state = campaign?.status ?? "draft";
      const failed = (statuses.failed ?? 0) + (statuses.dead ?? 0);
      return ok(`Welcome email campaign: ${state}.`, {
        audience,
        status: state,
        test_sent_at: campaign?.test_sent_at ?? null,
        released_at: campaign?.released_at ?? null,
        deliveries:
          campaign?.status === "released"
            ? {
                recipients: campaign.recipient_count,
                accepted: statuses.succeeded ?? 0,
                pending: statuses.pending ?? 0,
                failed,
              }
            : null,
        complete,
        next_step:
          state === "draft"
            ? "admin_announcement_send_test"
            : state === "test_sent"
              ? "admin_announcement_release"
              : complete
                ? null
                : "admin_announcement_process_batch",
      });
    },
  }),

  defineTool(meta.adminAnnouncementSendTest, {
    handler: (ctx) => sendPartnerPortalWelcomeTest(ctx),
  }),

  defineTool(meta.adminAnnouncementRelease, {
    handler: (ctx, input) => releasePartnerPortalWelcomeCampaign(ctx, input),
  }),

  defineTool(meta.adminAnnouncementProcessBatch, {
    handler: async (ctx) => {
      const result = await processWelcomeCampaignBatch(ctx);
      if (!result.ok) return result;
      const { jobs, ...counts } = result.data;
      // What the page reads from each batch.
      return ok(
        counts.pending > 0
          ? `${counts.sent} sent, ${counts.pending} still pending.`
          : `${counts.sent} sent, none pending.`,
        {
          batch: {
            processed: jobs.processed,
            succeeded: jobs.succeeded,
            failed: jobs.failed,
          },
          ...counts,
        },
      );
    },
  }),

  // --- Imports, legacy partners, audit --------------------------------------

  defineTool(meta.adminImportsList, {
    handler: async (ctx, input): Promise<CommandResult<unknown>> => {
      if (input.view === "monthly_summaries") {
        const { data, error } = await listLegacyMonthlySummaries(ctx.db);
        if (error)
          return fail(
            "monthly_summaries_unavailable",
            "The monthly summaries are unavailable.",
            { retryable: true },
          );
        const page = pageOfRows(
          (data ?? []).map((item) => ({
            month: item.month_label,
            entries: item.entry_count,
            total_investment_ugx: item.total_investment_ugx,
            partner_return_ugx: item.partner_return_ugx,
            ourmu_receivable_ugx: item.ourmu_receivable_ugx,
            profit_margin_ugx: item.profit_margin_ugx,
          })),
          input,
        );
        if ("ok" in page) return page;
        return ok(counted((data ?? []).length, "monthly summary", "monthly summaries"), page);
      }
      const { data, error } = await listImportBatches(ctx.db);
      if (error)
        return fail("imports_unavailable", "Data imports are unavailable.", {
          retryable: true,
        });
      const page = pageOfRows(
        (data ?? []).map((batch) => ({
          batch_id: batch.id,
          source_filename: batch.source_filename,
          staged_at: batch.staged_at,
          placements: batch.investment_count,
          partners: batch.partner_count,
          status: batch.status,
          principal_total_ugx: batch.principal_total_ugx,
          return_total_ugx: batch.return_total_ugx,
          payout_total_ugx: batch.payout_total_ugx,
          can_accept: batch.status === "staged",
        })),
        input,
      );
      if ("ok" in page) return page;
      return ok(
        (data ?? []).length
          ? counted((data ?? []).length, "import batch", "import batches")
          : "No production import has been staged.",
        page,
      );
    },
  }),

  defineTool(meta.adminImportAccept, {
    // The summary states the batch as the imports page shows it. The revision
    // is a hash of that state, so a batch that changes before the code is
    // used needs a new code. Only a staged batch has the form on the page.
    preview: async (ctx, input) => {
      const batch = await getImportBatch(ctx.db, input.batchId);
      if (!batch)
        return fail(
          "import_batch_not_found",
          "There is no import batch with that id. Read admin_imports_list.",
        );
      if (batch.status !== "staged")
        return fail(
          "import_batch_not_staged",
          `Only a staged import can be accepted; this one is ${batch.status}.`,
        );
      return ok("Preview.", {
        summary: `Accept the production import "${batch.source_filename}", staged ${dateTime(batch.staged_at)}: ${batch.investment_count} distinct placements for ${batch.partner_count} partners. Principal ${ugx(batch.principal_total_ugx)}, return ${ugx(batch.return_total_ugx)}, payout ${ugx(batch.payout_total_ugx)}. Accepting enables portal access for the imported partners and opens or closes the imported cycles. It cannot be undone in the portal.`,
        revision: createHash("sha256")
          .update(JSON.stringify(batch))
          .digest("hex"),
      });
    },
    handler: (ctx, input) =>
      acceptPartnerImport(ctx, fromTypedConfirmation(input)),
  }),

  defineTool(meta.adminLegacyPartnerLink, {
    handler: (ctx, input) =>
      claimLegacyPartner(ctx, fromTypedConfirmation(input)),
  }),

  defineTool(meta.adminAuditEventsList, {
    handler: async (ctx, input) => {
      const { data, error } = await listRecentAuditEvents(ctx.db);
      if (error)
        return fail("audit_unavailable", "Audit events are unavailable.", {
          retryable: true,
        });
      const page = pageOfRows(data ?? [], input);
      if ("ok" in page) return page;
      const agentCalls = await agentCallsForEvents(page.items);
      return ok(counted((data ?? []).length, "recent audit event", "recent audit events"), {
        items: page.items.map((event) => {
          const agentCall = agentCalls.get(event.request_id);
          return {
            id: event.id,
            created_at: event.created_at,
            action: event.action,
            entity_type: event.entity_type,
            entity_id: event.entity_id,
            actor_id: event.actor_id,
            request_id: event.request_id,
            agent: agentCall
              ? {
                  app: agentCall.clientName ?? "Unknown app",
                  tool: agentCall.tool,
                }
              : null,
          };
        }),
        next_cursor: page.next_cursor,
      });
    },
  }),

  // --- Newsletters (both roles) ---------------------------------------------

  defineTool(meta.partnerListNewsletters, {
    // The same published archive for every reader: no per-person rows.
    handler: async () => {
      const newsletters = listNewsletterSummaries();
      return ok(
        newsletters.length
          ? counted(newsletters.length, "published newsletter", "published newsletters")
          : "No newsletters have been published yet.",
        { newsletters },
      );
    },
  }),

  defineTool(meta.partnerGetNewsletter, {
    handler: async (ctx, input) => {
      const newsletter = getNewsletterWithText(input.slug);
      if (!newsletter)
        return fail(
          "newsletter_not_found",
          "There is no published newsletter with that slug. Read partner_list_newsletters.",
        );
      // Administrators read issues in the console, partners in their portal.
      const path =
        ctx.profile.role === "admin"
          ? `/admin/newsletters/${newsletter.slug}`
          : `/newsletters/${newsletter.slug}`;
      return ok(newsletter.title, {
        ...newsletter,
        url: new URL(path, getPublicEnv().NEXT_PUBLIC_APP_URL).toString(),
      });
    },
  }),
];
