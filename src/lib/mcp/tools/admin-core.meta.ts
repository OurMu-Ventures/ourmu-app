import { z } from "zod";

import {
  agreementVersionInput,
  bankInstructionsInput,
  campaignReleaseInput,
  closureResolutionInput,
  cycleFieldsInput,
  cycleStatusInput,
  cycleUpdateFieldsInput,
  importAcceptanceInput,
  jobInput,
  jobReconciliationInput,
  legacyPartnerLinkInput,
  maturityEmailSettingsInput,
} from "@/lib/commands/admin.input";
import { pageInput } from "@/lib/mcp/pagination";
import { withTypedConfirmation } from "@/lib/mcp/tools/shared";
import { defineToolMeta } from "@/lib/mcp/types";

// Administrator tools for the overview, cycles, agreements, settings, jobs,
// announcements, imports, closures and audit, and the newsletter tools both
// roles use. Pure data: no server imports. Handlers are in admin-core.ts.

const read = { kind: "read", critical: false, emailCount: 0 } as const;
const write = { kind: "write", critical: false, emailCount: 0 } as const;

// --- Overview ---------------------------------------------------------------

export const adminOverviewGet = defineToolMeta({
  name: "admin_overview_get",
  role: "admin",
  ...read,
  title: "Read the operations overview",
  description:
    "Returns the admin overview: pending applications, reservations awaiting activation and the age of the oldest, active investments, failed jobs, open-cycle capacity, reserved plus active principal, cycles that need an actual return, and how many closure requests wait.",
  inputSchema: z.object({}),
});

export const adminClosureRequestsList = defineToolMeta({
  name: "admin_closure_requests_list",
  role: "admin",
  ...read,
  title: "List pending account closure requests",
  description:
    "Lists the account closure requests waiting for a decision: the request id, the partner's name and their reason. Decide one with admin_closure_resolve.",
  inputSchema: z.object({ ...pageInput }),
});

export const adminNewsletterReadingReport = defineToolMeta({
  name: "admin_newsletter_reading_report",
  role: "admin",
  ...read,
  title: "Read the newsletter reading report",
  description:
    "Per published newsletter: active partners, unique readers, opens and how many reached the end. With slug, also pages through each partner's reading status. Counts visible browser visits only; reads by agents are never counted.",
  inputSchema: z.object({
    ...pageInput,
    slug: z
      .string()
      .max(100)
      .optional()
      .describe("One issue's slug, to list its partners' reading status."),
  }),
});

// --- Cycles and agreements --------------------------------------------------

export const adminCyclesList = defineToolMeta({
  name: "admin_cycles_list",
  role: "admin",
  ...read,
  title: "List investment cycles",
  description:
    "Lists investment cycles, newest opening first: dates, capacity, projected and actual return, status, the next status it can move to, whether it is an editable draft, and for funded cycles the actual-return state and totals.",
  inputSchema: z.object({
    ...pageInput,
    status: z
      .enum(["draft", "open", "closed", "matured"])
      .optional()
      .describe("Only cycles in this status."),
  }),
});

export const adminCycleGet = defineToolMeta({
  name: "admin_cycle_get",
  role: "admin",
  ...read,
  title: "Read one investment cycle",
  description:
    "Returns one investment cycle exactly as admin_cycles_list shows it.",
  inputSchema: z.object({ cycleId: z.uuid().describe("The cycle.") }),
});

export const adminCycleCreate = defineToolMeta({
  name: "admin_cycle_create",
  role: "admin",
  ...write,
  title: "Create a draft investment cycle",
  description:
    "Creates a draft cycle bound to the newest published, approved agreement (a 25% cycle needs an agreement with the projected return rate field). Partners cannot invest until it is opened with admin_cycle_set_status.",
  inputSchema: cycleFieldsInput,
});

export const adminCycleUpdate = defineToolMeta({
  name: "admin_cycle_update",
  role: "admin",
  ...write,
  title: "Edit a draft investment cycle",
  description:
    "Replaces every detail of a draft cycle created in the portal and re-binds it to the newest approved agreement. State all fields, not only the changed ones. Open, closed and imported cycles cannot be edited.",
  inputSchema: cycleUpdateFieldsInput,
});

export const adminCycleSetStatus = defineToolMeta({
  name: "admin_cycle_set_status",
  role: "admin",
  ...write,
  title: "Open, close or mature a cycle",
  description:
    "Moves a cycle one step: draft to open (partners can invest; only one cycle may be open), open to closed, or closed to matured (starts maturity handling). Cannot be reversed. Read admin_cycle_get first.",
  inputSchema: cycleStatusInput,
  destructive: true,
});

export const adminAgreementTemplateGet = defineToolMeta({
  name: "admin_agreement_template_get",
  role: "admin",
  ...read,
  title: "Read the agreement text offered for publication",
  description:
    "Returns the version label, title and full agreement text the publish form is pre-filled with. Use it as the starting point for admin_agreement_version_publish.",
  inputSchema: z.object({}),
});

export const adminAgreementVersionPublish = defineToolMeta({
  name: "admin_agreement_version_publish",
  role: "admin",
  ...write,
  title: "Publish an agreement version",
  description:
    "Publishes a new immutable agreement version that new and edited draft cycles bind to. legalConfirmation \"yes\" attests that legal counsel approved this exact text: ask the administrator before stating it. Cannot be edited or withdrawn.",
  inputSchema: agreementVersionInput,
  destructive: true,
});

// --- Settings ---------------------------------------------------------------

export const adminSettingsGet = defineToolMeta({
  name: "admin_settings_get",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read portal settings",
  description:
    "Returns the active receiving bank instructions partners are told to pay into, and the maturity email contacts with whether they are switched on.",
  inputSchema: z.object({}),
});

export const adminBankInstructionsSet = defineToolMeta({
  name: "admin_bank_instructions_set",
  role: "admin",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Replace the receiving bank instructions",
  description:
    "Replaces the bank account partners are told to pay into. Takes effect at once for every partner. Read admin_settings_get first and state every field in full.",
  inputSchema: bankInstructionsInput,
  destructive: true,
});

export const adminMaturityEmailSettingsSet = defineToolMeta({
  name: "admin_maturity_email_settings_set",
  role: "admin",
  ...write,
  title: "Set the maturity email contacts",
  description:
    "Replaces the team addresses copied on maturity emails and switches the copying on or off. Read admin_settings_get first and state the whole list.",
  inputSchema: maturityEmailSettingsInput,
  idempotent: true,
});

// --- Jobs -------------------------------------------------------------------

export const adminJobsList = defineToolMeta({
  name: "admin_jobs_list",
  role: "admin",
  ...read,
  title: "List background jobs",
  description:
    "Lists background jobs as the Jobs page does: those whose team copy needs review first, then the newest 250. Each has kind, entity, status, attempts, error code, next check, provider message id and the actions open on it.",
  inputSchema: z.object({
    ...pageInput,
    status: z
      .enum(["pending", "running", "succeeded", "failed", "dead"])
      .optional()
      .describe("Only jobs in this status."),
    needsAction: z
      .boolean()
      .optional()
      .describe("true: only jobs with an action open (retry, reconcile or review)."),
  }),
});

export const adminJobHealthGet = defineToolMeta({
  name: "admin_job_health_get",
  role: "admin",
  ...read,
  title: "Read job worker health",
  description:
    "Returns the worker trigger's health (status, problems, warnings, dispatcher, any pause on email sending, jobs failed or awaiting reconciliation in 24 hours, last maintenance) and the 20 most recent worker runs.",
  inputSchema: z.object({}),
});

export const adminJobRetry = defineToolMeta({
  name: "admin_job_retry",
  role: "admin",
  ...write,
  title: "Retry a job",
  description:
    "Queues a failed, dead or deferred job for one more attempt. Not for a job with error NEEDS_RECONCILIATION: use admin_job_reconcile_delivery for those.",
  inputSchema: jobInput,
});

export const adminJobReconcileDelivery = defineToolMeta({
  name: "admin_job_reconcile_delivery",
  role: "admin",
  ...write,
  title: "Reconcile an email of unknown delivery",
  description:
    "Settles a job with error NEEDS_RECONCILIATION. The administrator must first check the email provider (Resend): confirmed_delivered marks it sent; authorize_resend sends it again and can duplicate an email. Never choose without their answer.",
  inputSchema: jobReconciliationInput,
  destructive: true,
});

export const adminJobResolveCcReview = defineToolMeta({
  name: "admin_job_resolve_cc_review",
  role: "admin",
  ...write,
  title: "Mark a missed team copy as reviewed",
  description:
    "Clears the review flag on a maturity email whose team copy was missed. Only after the administrator has confirmed the partner recipient and told the team by other means.",
  inputSchema: jobInput,
});

// --- Announcements ----------------------------------------------------------

export const adminAnnouncementStatusGet = defineToolMeta({
  name: "admin_announcement_status_get",
  role: "admin",
  ...read,
  title: "Read the welcome email campaign status",
  description:
    "Returns the one-time Partner Portal welcome email campaign: the audience it would reach now (total, partners, admins), its state (draft, test_sent, released), delivery counts once released, and the next step.",
  inputSchema: z.object({}),
});

export const adminAnnouncementSendTest = defineToolMeta({
  name: "admin_announcement_send_test",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 1,
  title: "Send the welcome email test",
  description:
    "Sends the welcome campaign's test email to the calling administrator's own verified primary address and marks the campaign test_sent. Works once, while the campaign is a draft.",
  inputSchema: z.object({}),
});

export const adminAnnouncementRelease = defineToolMeta({
  name: "admin_announcement_release",
  role: "admin",
  ...write,
  title: "Release the welcome email campaign",
  description:
    "Queues one welcome email for every eligible account. Irreversible and one-time. Needs the test sent first and expectedCount equal to the audience total from admin_announcement_status_get. Then call admin_announcement_process_batch until nothing is pending.",
  inputSchema: campaignReleaseInput,
  destructive: true,
});

export const adminAnnouncementProcessBatch = defineToolMeta({
  name: "admin_announcement_process_batch",
  role: "admin",
  ...write,
  title: "Send the next batch of welcome emails",
  description:
    "Sends up to 10 queued emails of the released welcome campaign and returns the counts. Repeat while pending is above 0; stop when a call processes nothing or any are dead, and review those in admin_jobs_list.",
  inputSchema: z.object({}),
});

// --- Closures, imports, legacy partners, audit ------------------------------

export const adminClosureResolve = defineToolMeta({
  name: "admin_closure_resolve",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Resolve an account closure request",
  description:
    "Decides a pending account closure request. resolved closes the partner's account and removes their access; declined keeps the account active.",
  inputSchema: closureResolutionInput,
  destructive: true,
});

export const adminImportsList = defineToolMeta({
  name: "admin_imports_list",
  role: "admin",
  ...read,
  title: "List data imports",
  description:
    "Lists production import batches, newest first: file, when staged, placements, partners, totals, status and whether it can be accepted. With view monthly_summaries, lists the legacy month-by-month financial summaries instead.",
  inputSchema: z.object({
    ...pageInput,
    view: z
      .enum(["batches", "monthly_summaries"])
      .optional()
      .describe("What to list. Default batches."),
  }),
});

export const adminImportAccept = defineToolMeta({
  name: "admin_import_accept",
  role: "admin",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Accept a staged data import",
  description:
    "Accepts a staged production import: enables access for the imported partners and opens or closes the imported cycles. Read admin_imports_list first. typedConfirmation must be ACCEPT IMPORT. Cannot be undone here.",
  inputSchema: withTypedConfirmation(importAcceptanceInput),
  destructive: true,
});

export const adminLegacyPartnerLink = defineToolMeta({
  name: "admin_legacy_partner_link",
  role: "admin",
  ...write,
  title: "Link a legacy partner to a login",
  description:
    "Creates a login for a legacy partner under their verified email, or reuses an existing login with that email, and attaches their investment history to it. Sends no email. typedConfirmation must be LINK PARTNER. Cannot be undone here.",
  inputSchema: withTypedConfirmation(legacyPartnerLinkInput),
  destructive: true,
});

export const adminAuditEventsList = defineToolMeta({
  name: "admin_audit_events_list",
  role: "admin",
  ...read,
  title: "List recent audit events",
  description:
    "Lists the newest 250 audit events as the Audit page does: time, action, entity, actor id (null for the system), request id, and the app and tool when an AI agent made the change.",
  inputSchema: z.object({ ...pageInput }),
});

// --- Newsletters (both roles) -----------------------------------------------

export const partnerListNewsletters = defineToolMeta({
  name: "partner_list_newsletters",
  role: "partner",
  ...read,
  title: "List the partner newsletters",
  description:
    "Lists the published partner newsletters, newest first: slug, title, month and summary. Read one with partner_get_newsletter.",
  inputSchema: z.object({}),
});

export const partnerGetNewsletter = defineToolMeta({
  name: "partner_get_newsletter",
  role: "partner",
  ...read,
  title: "Read a partner newsletter",
  description:
    "Returns one published newsletter as text, with photographs described in words, and its portal link. Its figures are editorial, not the caller's live portfolio. Reading it here is not counted in reading statistics.",
  inputSchema: z.object({
    slug: z.string().max(100).describe("The issue's slug, from partner_list_newsletters."),
  }),
});

export const adminCoreToolMeta = [
  adminOverviewGet,
  adminClosureRequestsList,
  adminClosureResolve,
  adminNewsletterReadingReport,
  adminCyclesList,
  adminCycleGet,
  adminCycleCreate,
  adminCycleUpdate,
  adminCycleSetStatus,
  adminAgreementTemplateGet,
  adminAgreementVersionPublish,
  adminSettingsGet,
  adminBankInstructionsSet,
  adminMaturityEmailSettingsSet,
  adminJobsList,
  adminJobHealthGet,
  adminJobRetry,
  adminJobReconcileDelivery,
  adminJobResolveCcReview,
  adminAnnouncementStatusGet,
  adminAnnouncementSendTest,
  adminAnnouncementRelease,
  adminAnnouncementProcessBatch,
  adminImportsList,
  adminImportAccept,
  adminLegacyPartnerLink,
  adminAuditEventsList,
  partnerListNewsletters,
  partnerGetNewsletter,
];
