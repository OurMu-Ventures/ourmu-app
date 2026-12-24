import { ALL_TOOL_META, type ToolArea } from "@/lib/mcp/tools/meta";

// The parity manifest: everything a person can do or see in the browser, and
// the tool that lets an agent do or see the same thing, or the reason there is
// none. tests/unit/mcp-parity.test.ts reads the source tree with the TypeScript
// compiler and fails when an action, page, route or browser-side call is
// missing here, or when an entry here no longer exists in the code.
//
// Pure data: no server imports.

export type ParityEntry =
  | {
      kind: "tools";
      /** The area that owns the entry: its engineers build the tools. */
      area: ToolArea;
      /** Every tool that together covers this surface. */
      tools: readonly string[];
      note?: string;
    }
  | { kind: "excluded"; reason: string };

function tools(
  area: ToolArea,
  names: readonly string[],
  note?: string,
): ParityEntry {
  return note
    ? { kind: "tools", area, tools: names, note }
    : { kind: "tools", area, tools: names };
}

function excluded(reason: string): ParityEntry {
  return { kind: "excluded", reason };
}

/**
 * Every Server Action, as "file#function": the exported functions of every
 * file under src that starts with "use server" (src/actions and any
 * actions.ts beside a page), and any function with its own "use server"
 * directive.
 */
export const ACTION_PARITY: Record<string, ParityEntry> = {
  "src/actions/admin-payout.ts#saveAdminPayoutDestination": tools(
    "maturity",
    ["admin_save_maturity_payout_destination"],
  ),
  "src/actions/admin.ts#createCycle": tools("admin-core", [
    "admin_cycle_create",
  ]),
  "src/actions/admin.ts#updateCycle": tools("admin-core", [
    "admin_cycle_update",
  ]),
  "src/actions/admin.ts#setCycleStatus": tools("admin-core", [
    "admin_cycle_set_status",
  ]),
  "src/actions/admin.ts#createAgreementVersion": tools("admin-core", [
    "admin_agreement_version_publish",
  ]),
  "src/actions/admin.ts#saveBankInstructions": tools("admin-core", [
    "admin_bank_instructions_set",
  ]),
  "src/actions/admin.ts#saveMaturityEmailSettings": tools("admin-core", [
    "admin_maturity_email_settings_set",
  ]),
  "src/actions/admin.ts#resolveMaturityCcReview": tools("admin-core", [
    "admin_job_resolve_cc_review",
  ]),
  "src/actions/admin.ts#retryJob": tools("admin-core", ["admin_job_retry"]),
  "src/actions/admin.ts#reconcileJobDelivery": tools("admin-core", [
    "admin_job_reconcile_delivery",
  ]),
  "src/actions/admin.ts#sendPartnerPortalWelcomeTest": tools("admin-core", [
    "admin_announcement_send_test",
  ]),
  "src/actions/admin.ts#releasePartnerPortalWelcomeCampaign": tools(
    "admin-core",
    ["admin_announcement_release"],
  ),
  "src/actions/admin.ts#resolveClosure": tools("admin-core", [
    "admin_closure_resolve",
  ]),
  "src/actions/admin.ts#acceptPartnerImport": tools("admin-core", [
    "admin_import_accept",
  ]),
  "src/actions/admin.ts#claimLegacyPartner": tools("admin-core", [
    "admin_legacy_partner_link",
  ]),
  "src/actions/agent-access.ts#revokeOwnAgentAccess": tools("agent", [
    "partner_agent_grant_revoke",
  ]),
  "src/actions/agent-access.ts#adminRevokeAgentAccess": excluded(
    "Ending another person's agent access stays a browser-only control, so an agent can never cut off or keep alive someone else's agent.",
  ),
  "src/actions/agent-access.ts#adminRevokeAllAgentAccess": excluded(
    "Ending every agent's access is the emergency control. It stays in the browser so it still works when agents are the problem.",
  ),
  "src/actions/agent-access.ts#setAgentAccessEnabled": excluded(
    "The switch that turns agent access on or off stays in the browser: an agent must not be able to turn itself back on.",
  ),
  "src/actions/applications.ts#createInvitation": tools("onboarding-profile", [
    "admin_create_invitation",
  ]),
  "src/actions/applications.ts#revokeInvitation": tools("onboarding-profile", [
    "admin_revoke_invitation",
  ]),
  "src/actions/applications.ts#reissueInvitation": tools("onboarding-profile", [
    "admin_reissue_invitation",
  ]),
  "src/actions/applications.ts#submitApplication": excluded(
    "The applicant is not signed in: they hold only an invitation link. A tool would have to accept a national ID number from an unidentified caller.",
  ),
  "src/actions/applications.ts#approveApplication": tools(
    "onboarding-profile",
    ["admin_approve_application"],
  ),
  "src/actions/applications.ts#rejectApplication": tools("onboarding-profile", [
    "admin_reject_application",
  ]),
  "src/actions/auth.ts#requestMagicLink": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/actions/auth.ts#signInTestAccount": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/actions/auth.ts#signOut": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/actions/bank-deposits.ts#allocateBankDeposit": tools("admin-money", [
    "admin_allocate_bank_deposit",
  ]),
  "src/actions/cycle-returns.ts#previewCycleActualReturn": tools(
    "admin-money",
    ["admin_preview_cycle_actual_return"],
  ),
  "src/actions/cycle-returns.ts#recordCycleActualReturn": tools("admin-money", [
    "admin_record_cycle_actual_return",
  ]),
  "src/actions/dashboard-preferences.ts#setPastInvestmentsHidden": tools(
    "partner-investing",
    ["partner_list_investments"],
    "The toggle only changes what the dashboard shows. The tool takes includePast instead of storing a preference.",
  ),
  "src/actions/deposit-slips.ts#listDepositSlips": tools("partner-investing", [
    "partner_list_deposit_slips",
    "admin_list_deposit_slips",
  ]),
  "src/actions/deposit-slips.ts#reserveDepositSlip": tools(
    "partner-investing",
    ["partner_upload_deposit_slip", "partner_reserve_deposit_slip_upload"],
    "The upload tool reserves, stores, checks and finalizes a file of up to 2 MiB. For a larger file the second tool reserves and returns a one-time upload address.",
  ),
  "src/actions/deposit-slips.ts#finalizeDepositSlip": tools(
    "partner-investing",
    ["partner_upload_deposit_slip", "partner_finalize_deposit_slip"],
    "The upload tool finalizes its own file. A file sent to a reserved upload address is attached only by the finalize tool, which runs the same checks.",
  ),
  "src/actions/deposit-slips.ts#removeDepositSlip": tools("partner-investing", [
    "partner_remove_deposit_slip",
  ]),
  "src/actions/deposit-slips.ts#viewDepositSlip": tools("partner-investing", [
    "partner_view_deposit_slip",
    "admin_view_deposit_slip",
  ]),
  "src/actions/investment-accounts.ts#saveInvestmentAccount": tools(
    "partner-investing",
    ["partner_save_investment_account"],
    "One tool opens, renames and archives, exactly like the one form action.",
  ),
  "src/actions/investment-accounts.ts#moveInvestmentAccount": tools(
    "partner-investing",
    ["partner_move_investment"],
  ),
  "src/actions/investments.ts#renameInvestment": tools("partner-investing", [
    "partner_rename_investment",
  ]),
  "src/actions/investments.ts#renameInvestmentForm": tools(
    "partner-investing",
    ["partner_rename_investment"],
    "The form variant of renameInvestment.",
  ),
  "src/actions/investments.ts#requestInvestment": tools("partner-investing", [
    "partner_reserve_investment",
  ]),
  "src/actions/investments.ts#cancelInvestment": tools("partner-investing", [
    "partner_cancel_reservation",
  ]),
  "src/actions/investments.ts#activateInvestment": tools("partner-investing", [
    "admin_activate_investment",
  ]),
  "src/actions/investments.ts#expireInvestment": tools("partner-investing", [
    "admin_expire_reservation",
  ]),
  "src/actions/investments.ts#getAgreementDownloadUrl": tools(
    "partner-investing",
    ["partner_get_agreement_document", "admin_get_agreement_document"],
  ),
  "src/actions/maturity.ts#submitMaturityInstruction": tools(
    "maturity",
    ["partner_submit_maturity_choice"],
    "Needs the emailed code only when the choice reinvests (it then records an agreement acceptance, and every revision needs its own code). A full withdrawal runs directly. The paired read is partner_get_investment.",
  ),
  "src/actions/maturity.ts#beginMaturityProcessing": tools("maturity", [
    "admin_begin_maturity_processing",
  ]),
  "src/actions/maturity.ts#fulfillMaturityInstruction": tools(
    "maturity",
    ["admin_fulfill_maturity_instruction"],
    "The form works out propose or complete in the browser; admin_preview_maturity_fulfillment gives the agent the same answer.",
  ),
  "src/actions/maturity.ts#confirmMaturityAmounts": tools(
    "maturity",
    ["partner_confirm_maturity_amounts"],
    "Deliberately not gated by a code: it records no agreement acceptance (owner decision, design 9.2).",
  ),
  "src/actions/maturity.ts#recordInPersonMaturityConfirmation": excluded(
    "An administrator uses the signed-in portal with two-factor authentication to attest to in-person evidence for the displayed proposal.",
  ),
  "src/actions/maturity.ts#reopenMaturityInstruction": tools("maturity", [
    "admin_reopen_maturity_instruction",
  ]),
  "src/actions/maturity.ts#acceptStandingTerms": tools("admin-money", [
    "partner_accept_standing_terms",
  ]),
  "src/actions/maturity.ts#revokeStandingTerms": tools("admin-money", [
    "partner_revoke_standing_terms",
  ]),
  "src/actions/newsletters.ts#recordNewsletterVisit": excluded(
    "Reading statistics count people reading in the browser. An agent fetching a newsletter is not a person reading it, so agent reads are not counted.",
  ),
  "src/actions/offline-reinvestment.ts#recordOfflineReinvestment": tools(
    "admin-money",
    ["admin_record_offline_reinvestment"],
  ),
  "src/actions/offline-reinvestment.ts#completeOfflineReinvestment": tools(
    "admin-money",
    ["admin_complete_offline_reinvestment"],
  ),
  "src/actions/offline-reinvestment.ts#revokeOfflineReinvestment": tools(
    "admin-money",
    ["admin_revoke_offline_reinvestment"],
  ),
  "src/actions/profile.ts#requestPrimaryEmailChange": tools(
    "onboarding-profile",
    ["partner_request_primary_email_change"],
  ),
  "src/actions/profile.ts#promoteAdditionalEmail": tools("onboarding-profile", [
    "partner_promote_email_contact",
  ]),
  "src/actions/profile.ts#confirmPrimaryEmailChange": tools(
    "onboarding-profile",
    ["partner_confirm_primary_email_change"],
  ),
  "src/actions/profile.ts#addAccountEmail": tools("onboarding-profile", [
    "partner_add_email_contact",
  ]),
  "src/actions/profile.ts#resendAccountEmailVerification": tools(
    "onboarding-profile",
    ["partner_resend_email_verification"],
  ),
  "src/actions/profile.ts#removeAccountEmail": tools("onboarding-profile", [
    "partner_remove_email_contact",
  ]),
  "src/actions/profile.ts#saveNextOfKin": tools("onboarding-profile", [
    "partner_save_next_of_kin",
  ]),
  "src/actions/profile.ts#requestAccountClosure": tools("onboarding-profile", [
    "partner_request_account_closure",
  ]),
  "src/actions/receipts.ts#downloadInvestmentReceipt": tools(
    "partner-investing",
    ["partner_issue_receipt"],
  ),
  "src/actions/receipts.ts#downloadAdminReceipt": tools("partner-investing", [
    "admin_get_receipt_document",
  ]),
  "src/actions/receipts.ts#getReceiptDownloadUrl": tools("partner-investing", [
    "partner_get_receipt_document",
    "admin_get_receipt_document",
  ]),
  "src/app/(public)/oauth/consent/[authorizationId]/actions.ts#approveAgentAccess":
    excluded(
      "Approving an agent is the person's own decision, made in the browser (with an authenticator code for administrators). An agent must never approve an agent.",
    ),
  "src/app/(public)/oauth/consent/[authorizationId]/actions.ts#denyAgentAccess":
    excluded(
      "Refusing a connection request belongs to the same browser screen as approving it. An agent removes its own access with the grant revoke tool.",
    ),
};

/**
 * Every page.tsx and route.ts under src/app, and every other file that imports
 * the browser database client or calls fetch().
 */
export const SURFACE_PARITY: Record<string, ParityEntry> = {
  "src/app/(admin)/admin/(console)/activations/page.tsx": tools("admin-money", [
    "admin_list_pending_activations",
    "admin_list_deposit_slips",
  ]),
  "src/app/(admin)/admin/(console)/announcements/page.tsx": tools(
    "admin-core",
    ["admin_announcement_status_get"],
  ),
  "src/app/(admin)/admin/(console)/applications/page.tsx": tools(
    "onboarding-profile",
    ["admin_list_applications", "admin_list_invitations"],
  ),
  "src/app/(admin)/admin/(console)/audit/page.tsx": tools("admin-core", [
    "admin_audit_events_list",
  ]),
  "src/app/(admin)/admin/(console)/cycles/page.tsx": tools(
    "admin-core",
    ["admin_cycles_list", "admin_cycle_get", "admin_agreement_template_get"],
    "The template tool returns the agreement text the publish form is pre-filled with.",
  ),
  "src/app/(admin)/admin/(console)/deposits/page.tsx": tools("admin-money", [
    "admin_list_bank_deposits",
    "admin_review_deposit",
  ]),
  "src/app/(admin)/admin/(console)/imports/page.tsx": tools(
    "admin-core",
    ["admin_imports_list"],
    "Also returns the legacy monthly summaries the page shows.",
  ),
  "src/app/(admin)/admin/(console)/investments/page.tsx": tools("admin-money", [
    "admin_list_investments",
  ]),
  "src/app/(admin)/admin/(console)/invitations/page.tsx": excluded(
    "Only redirects to the invitations tab of the applications page, which has its own tool.",
  ),
  "src/app/(admin)/admin/(console)/jobs/page.tsx": tools(
    "admin-core",
    ["admin_jobs_list", "admin_job_health_get"],
    "Health also returns the recent worker runs the page shows.",
  ),
  "src/app/(admin)/admin/(console)/maturities/offline/page.tsx": tools(
    "admin-money",
    [
      "admin_list_offline_reinvestment_candidates",
      "admin_review_offline_reinvestment",
      "admin_list_offline_authorizations",
    ],
  ),
  "src/app/(admin)/admin/(console)/maturities/page.tsx": tools(
    "maturity",
    [
      "admin_list_maturity_instructions",
      "admin_reveal_payout_destination",
      "admin_preview_maturity_fulfillment",
    ],
    "The page decrypts every listed payout account number. The list tool returns the last four digits only; the full number comes from the reveal tool, one instruction at a time, under the page's own rule (not for reported-paid investments), and each reveal writes an audit event the page does not.",
  ),
  "src/app/(admin)/admin/(console)/newsletters/[slug]/page.tsx": tools(
    "admin-core",
    ["partner_get_newsletter"],
    "Administrators are offered the partner tools too.",
  ),
  "src/app/(admin)/admin/(console)/newsletters/page.tsx": tools(
    "admin-core",
    ["partner_list_newsletters"],
    "Administrators are offered the partner tools too.",
  ),
  "src/app/(admin)/admin/(console)/page.tsx": tools("admin-core", [
    "admin_overview_get",
    "admin_closure_requests_list",
    "admin_newsletter_reading_report",
  ]),
  "src/app/(admin)/admin/(console)/partners/[kind]/[id]/page.tsx": tools(
    "admin-money",
    ["admin_get_partner_portfolio"],
  ),
  "src/app/(admin)/admin/(console)/partners/page.tsx": tools(
    "admin-money",
    ["admin_search_partners"],
    "A filter returns the partners not yet linked to a login.",
  ),
  "src/app/(admin)/admin/(console)/reports/details/page.tsx": tools(
    "admin-money",
    ["admin_report_details_list"],
  ),
  "src/app/(admin)/admin/(console)/reports/export/route.ts": tools(
    "admin-money",
    ["admin_report_export"],
    "Must write the same report.exported audit event as the route.",
  ),
  "src/app/(admin)/admin/(console)/reports/page.tsx": tools("admin-money", [
    "admin_report_get",
  ]),
  "src/app/(admin)/admin/(console)/settings/page.tsx": tools(
    "admin-core",
    ["admin_settings_get"],
    "The agent access panel on this page is browser-only: see the agent-access actions.",
  ),
  "src/app/(admin)/admin/mfa/page.tsx": excluded(
    "Setting up two-factor sign-in needs the person and their authenticator app in the browser. An agent's access already depends on it.",
  ),
  "src/app/(investor)/account/closure/page.tsx": tools("onboarding-profile", [
    "partner_request_account_closure",
  ]),
  "src/app/(investor)/accounts/page.tsx": tools("partner-investing", [
    "partner_list_investment_accounts",
    "partner_save_investment_account",
  ]),
  "src/app/(investor)/agreements/[id]/page.tsx": tools("partner-investing", [
    "partner_get_agreement_document",
  ]),
  "src/app/(investor)/dashboard/page.tsx": tools("partner-investing", [
    "partner_get_portfolio",
    "partner_list_investments",
  ]),
  "src/app/(investor)/investments/[id]/page.tsx": tools("partner-investing", [
    "partner_get_investment",
  ]),
  "src/app/(investor)/investments/new/page.tsx": tools(
    "partner-investing",
    ["partner_get_investment_opportunity", "partner_reserve_investment"],
    "The page loads the agreement's content hash without printing it. The tool returns it, because the confirmation of a reservation names the exact agreement text by that hash.",
  ),
  "src/app/(investor)/investments/page.tsx": tools("partner-investing", [
    "partner_list_investments",
  ]),
  "src/app/(investor)/newsletters/[slug]/page.tsx": tools(
    "admin-core",
    ["partner_get_newsletter"],
    "Returns the issue as text with photographs described. Reading it is not counted: see recordNewsletterVisit.",
  ),
  "src/app/(investor)/newsletters/page.tsx": tools("admin-core", [
    "partner_list_newsletters",
  ]),
  "src/app/(investor)/participation-agreements/[id]/page.tsx": tools(
    "partner-investing",
    ["partner_get_participation_agreement"],
  ),
  "src/app/(investor)/profile/emails/confirm/page.tsx": tools(
    "onboarding-profile",
    ["partner_get_primary_email_change"],
  ),
  "src/app/(investor)/profile/page.tsx": tools("onboarding-profile", [
    "partner_get_profile",
    "partner_agent_grants_list",
  ]),
  "src/app/(investor)/receipts/[id]/page.tsx": tools("partner-investing", [
    "partner_get_receipt_document",
  ]),
  "src/app/(public)/apply/[token]/page.tsx": excluded(
    "The application form is for someone who is not signed in and holds only an invitation link. See submitApplication.",
  ),
  "src/app/(public)/auth/confirm/route.ts": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/app/(public)/auth/email/verify/route.ts": excluded(
    "Opening this link from the mailbox is the proof that the mailbox belongs to the partner. A tool taking the pasted link would weaken that proof.",
  ),
  "src/app/(public)/auth/start/page.tsx": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/app/(public)/login/page.tsx": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/app/(public)/oauth/consent/[authorizationId]/page.tsx": excluded(
    "This is where a person approves an agent. The person must do it themselves in the browser, never an agent.",
  ),
  "src/app/(public)/oauth/consent/page.tsx": excluded(
    "This is where a person approves an agent. The person must do it themselves in the browser, never an agent.",
  ),
  "src/app/(public)/page.tsx": excluded(
    "The public welcome page: it shows no account data and sends signed-in people to their home page.",
  ),
  "src/app/(public)/privacy/page.tsx": tools("agent", [
    "partner_legal_documents_get",
  ]),
  "src/app/(public)/risk-disclosure/page.tsx": tools("agent", [
    "partner_legal_documents_get",
  ]),
  "src/app/(public)/terms/page.tsx": tools("agent", [
    "partner_legal_documents_get",
  ]),
  "src/app/(public)/test/page.tsx": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/app/.well-known/oauth-protected-resource/[[...path]]/route.ts": excluded(
    "Tells an agent where to sign in before it has any access. It is part of connecting, not something a connected agent uses.",
  ),
  "src/app/api/admin/announcements/welcome/process/route.ts": tools(
    "admin-core",
    ["admin_announcement_process_batch"],
    "One batch per call, like one request from the page.",
  ),
  "src/app/api/cron/jobs/route.ts": excluded(
    "Runs on a schedule and is called by the scheduler with its own secret. No person uses it, so there is nothing for an agent to do here.",
  ),
  "src/app/api/cron/maintenance/route.ts": excluded(
    "Runs on a schedule and is called by the scheduler with its own secret. No person uses it, so there is nothing for an agent to do here.",
  ),
  "src/app/api/health/ready/route.ts": excluded(
    "A readiness check for monitoring. It reports no account data and no person uses it.",
  ),
  "src/app/api/mcp/route.ts": excluded(
    "This is the agent endpoint itself: every tool is reached through it.",
  ),
  "src/components/AuthStartClient.tsx": excluded(
    "This is the browser sign-in. An agent signs in through the OAuth consent flow instead, and ending its access is the grant revoke tool.",
  ),
  "src/components/DepositSlips.tsx": tools(
    "partner-investing",
    [
      "partner_upload_deposit_slip",
      "partner_reserve_deposit_slip_upload",
      "partner_finalize_deposit_slip",
      "partner_list_deposit_slips",
      "partner_view_deposit_slip",
      "partner_remove_deposit_slip",
    ],
    "The browser sends the file straight to storage. The upload tool takes the file itself; the reserve and finalize pair is the browser's own route. Both run the same checks.",
  ),
  "src/components/MfaPanel.tsx": excluded(
    "Setting up two-factor sign-in needs the person and their authenticator app in the browser. An agent's access already depends on it.",
  ),
  "src/components/PartnerPortalCampaignControls.tsx": tools("admin-core", [
    "admin_announcement_process_batch",
    "admin_announcement_send_test",
    "admin_announcement_release",
  ]),
  "src/lib/supabase/admin.ts": excluded(
    "Not a screen: this wraps the server's own database connection. It is listed only because it calls fetch.",
  ),
};

/**
 * Tools that give an agent something the browser does not show in the same
 * form. Each needs a reason. A tool that appears in no entry above must be
 * listed here.
 */
export const DELIBERATE_ADDITIONS: Record<string, string> = {};

export type ParityStatus = "done" | "pending" | "excluded";

const registered: ReadonlySet<string> = new Set(
  ALL_TOOL_META.map((meta) => meta.name),
);

/** "done" when every tool the entry names is registered. */
export function parityStatus(
  entry: ParityEntry,
  names: ReadonlySet<string> = registered,
): ParityStatus {
  if (entry.kind === "excluded") return "excluded";
  return entry.tools.every((name) => names.has(name)) ? "done" : "pending";
}

export function parityEntries(): [string, ParityEntry][] {
  return [...Object.entries(ACTION_PARITY), ...Object.entries(SURFACE_PARITY)];
}

/** Entries whose tools are not all built yet, with the tools still missing. */
export function pendingParity(
  names: ReadonlySet<string> = registered,
): { key: string; area: ToolArea; missing: string[] }[] {
  return parityEntries().flatMap(([key, entry]) =>
    entry.kind === "tools" && parityStatus(entry, names) === "pending"
      ? [
          {
            key,
            area: entry.area,
            missing: entry.tools.filter((name) => !names.has(name)),
          },
        ]
      : [],
  );
}
