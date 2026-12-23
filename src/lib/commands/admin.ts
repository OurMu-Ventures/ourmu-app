import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";

import { withChannel } from "@/lib/commands/audit";
import type { AdminCtx, CommandDb } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import type { Json } from "@/lib/database.types";
import { audit } from "@/lib/db";
import { EMAIL_DEFERRAL_CODES } from "@/lib/email/quota";
import { sendTransactionalEmail } from "@/lib/email/send";
import { getPublicEnv } from "@/lib/env";

import type {
  AgreementVersionInput,
  BankInstructionsInput,
  CampaignReleaseInput,
  ClosureResolutionInput,
  CycleInput,
  CycleStatusInput,
  ImportAcceptanceInput,
  JobInput,
  JobReconciliationInput,
  LegacyPartnerLinkInput,
  MaturityEmailSettingsInput,
} from "@/lib/commands/admin.input";

export {
  agreementVersionInput,
  bankInstructionsInput,
  campaignReleaseInput,
  closureResolutionInput,
  cycleFieldsInput,
  cycleInput,
  cycleStatusInput,
  cycleUpdateFieldsInput,
  cycleValidationMessage,
  importAcceptanceInput,
  jobInput,
  jobReconciliationInput,
  legacyPartnerLinkInput,
  maturityEmailSettingsInput,
} from "@/lib/commands/admin.input";

// Commands behind src/actions/admin.ts. Each takes an administrator context
// (the proof that requireAdmin, or the MCP equivalent, already ran) and never
// touches cookies, headers or redirects.

/** Replaces the active receiving bank instructions. */
export async function saveBankInstructions(
  ctx: AdminCtx,
  input: BankInstructionsInput,
  expectedState?: Json,
): Promise<CommandResult<{ bankInstructionsId: string }>> {
  if (ctx.channel === "mcp" && !expectedState)
    return fail(
      "confirmation_required",
      "Confirm the bank instructions again.",
    );
  const event = withChannel(ctx, {
    action: "bank_instructions.activated",
    entityType: "bank_instructions",
    requestId: ctx.newRequestId(),
  });
  const { data, error } = await ctx.db.rpc("activate_bank_instructions", {
    p_admin_id: ctx.userId,
    p_bank_name: input.bankName,
    p_account_name: input.accountName,
    p_account_number: input.accountNumber,
    p_branch: input.branch || null,
    p_swift_code: input.swiftCode || null,
    p_instructions: input.instructions,
    p_request_id: event.requestId,
    ...(expectedState ? { p_expected: expectedState } : {}),
    ...(event.metadata ? { p_metadata: event.metadata } : {}),
  });
  if (error?.code === "40001")
    return fail(
      "bank_instructions_changed",
      "The bank instructions changed. Request a new confirmation code.",
    );
  if (error || !data)
    return fail(
      "bank_instructions_not_activated",
      "Bank instructions could not be activated.",
    );
  revalidatePath("/admin/settings");
  return ok("Receiving bank instructions updated.", {
    bankInstructionsId: data,
  });
}

/** Resolves or declines a pending account closure request. */
export async function resolveClosure(
  ctx: AdminCtx,
  input: ClosureResolutionInput,
): Promise<
  CommandResult<{ closureId: string; outcome: "resolved" | "declined" }>
> {
  const { closureId, outcome } = input;
  const admin = ctx.db;
  const { data: closure } = await admin
    .from("account_closure_requests")
    .select("user_id")
    .eq("id", closureId)
    .eq("status", "requested")
    .single();
  if (!closure)
    return fail("closure_not_pending", "Closure request is no longer pending");
  await admin
    .from("account_closure_requests")
    .update({
      status: outcome,
      resolved_by: ctx.userId,
      resolved_at: new Date().toISOString(),
      resolution_notes: input.notes || null,
    })
    .eq("id", closureId);
  await admin
    .from("profiles")
    .update({ access_status: outcome === "resolved" ? "closed" : "active" })
    .eq("id", closure.user_id);
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: `account.closure_${outcome}`,
      entityType: "account_closure_request",
      entityId: closureId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin");
  return ok(
    outcome === "resolved"
      ? "Closure request resolved. The account is closed."
      : "Closure request declined. The account stays active.",
    { closureId, outcome },
  );
}

/**
 * The newest published, legally approved agreement a cycle at this rate can
 * bind to, or null. A 25% cycle needs a template with the rate field.
 */
async function latestAgreementId(admin: CommandDb, projectedReturnBps: number) {
  const query = admin
    .from("agreement_versions")
    .select("id,template_markdown")
    .eq("is_legally_approved", true)
    .not("published_at", "is", null);
  if (projectedReturnBps === 2500)
    query.like("template_markdown", "%{{PROJECTED\\_RETURN\\_RATE}}%");
  const { data, error } = await query
    .order("published_at", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data || /PLACEHOLDER|TBD/i.test(data.template_markdown))
    return null;
  return data.id;
}

/** Creates a draft cycle bound to the newest approved agreement. */
export async function createCycle(
  ctx: AdminCtx,
  input: CycleInput,
): Promise<CommandResult<{ cycleId: string }>> {
  const admin = ctx.db;
  const agreementVersionId = await latestAgreementId(
    admin,
    input.projectedReturnBps,
  );
  if (!agreementVersionId)
    return fail(
      "approved_agreement_required",
      input.projectedReturnBps === 2500
        ? "Publish an approved agreement with the projected return rate field before creating a 25% cycle."
        : "Publish an approved agreement before creating a cycle.",
    );
  const { data, error } = await admin
    .from("investment_cycles")
    .insert({
      name: input.name,
      opens_at: input.opensAt,
      closes_at: input.closesAt,
      maturity_date: input.maturityDate,
      capacity_ugx: Number(input.capacityUgx),
      projected_return_bps: input.projectedReturnBps,
      agreement_version_id: agreementVersionId,
      created_by: ctx.userId,
    })
    .select("id")
    .single();
  if (error || !data)
    return fail("cycle_not_created", "Cycle creation failed.");
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "cycle.created",
      entityType: "investment_cycle",
      entityId: data.id,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin/cycles");
  return ok("Draft cycle created.", { cycleId: data.id });
}

/** Replaces a draft cycle's details and re-binds it to the newest approved agreement. */
export async function updateCycle(
  ctx: AdminCtx,
  input: CycleInput & { cycleId: string },
): Promise<CommandResult<{ cycleId: string }>> {
  const admin = ctx.db;
  const agreementVersionId = await latestAgreementId(
    admin,
    input.projectedReturnBps,
  );
  if (!agreementVersionId)
    return fail(
      "approved_agreement_required",
      input.projectedReturnBps === 2500
        ? "Publish an approved agreement with the projected return rate field before setting a 25% rate."
        : "Publish an approved agreement before editing a cycle.",
    );
  const { data, error } = await admin
    .from("investment_cycles")
    .update({
      name: input.name,
      opens_at: input.opensAt,
      closes_at: input.closesAt,
      maturity_date: input.maturityDate,
      capacity_ugx: Number(input.capacityUgx),
      projected_return_bps: input.projectedReturnBps,
      agreement_version_id: agreementVersionId,
    })
    .eq("id", input.cycleId)
    .eq("status", "draft")
    .select("id")
    .maybeSingle();
  if (error || !data)
    return fail("cycle_not_draft", "Only a valid draft cycle can be edited.");
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "cycle.updated",
      entityType: "investment_cycle",
      entityId: input.cycleId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin/cycles");
  return ok("Draft cycle updated.", { cycleId: input.cycleId });
}

/** Moves a cycle one step: draft to open, open to closed, closed to matured. */
export async function setCycleStatus(
  ctx: AdminCtx,
  input: CycleStatusInput,
): Promise<
  CommandResult<{ cycleId: string; status: CycleStatusInput["status"] }>
> {
  const { cycleId, status } = input;
  const admin = ctx.db;
  const { data: current } = await admin
    .from("investment_cycles")
    .select("status,agreement_version_id")
    .eq("id", cycleId)
    .single();
  if (!current) return fail("cycle_not_found", "Cycle not found");
  const permitted =
    (current.status === "draft" && status === "open") ||
    (current.status === "open" && status === "closed") ||
    (current.status === "closed" && status === "matured");
  if (!permitted)
    return fail(
      "cycle_transition_not_allowed",
      `The ${current.status} cycle cannot transition to ${status}.`,
    );
  if (status === "open") {
    if (!current.agreement_version_id)
      return fail(
        "approved_agreement_required",
        "An approved agreement is required before opening a cycle.",
      );
    const { data: agreement } = await admin
      .from("agreement_versions")
      .select("is_legally_approved,published_at,template_markdown")
      .eq("id", current.agreement_version_id)
      .single();
    if (
      !agreement?.is_legally_approved ||
      !agreement.published_at ||
      /PLACEHOLDER|TBD/i.test(agreement.template_markdown)
    )
      return fail(
        "approved_agreement_required",
        "A published, legally approved, non-placeholder agreement is required.",
      );
  }
  const { error } = await admin
    .from("investment_cycles")
    .update({ status })
    .eq("id", cycleId);
  if (error)
    return status === "open" && error.code === "23505"
      ? fail("another_cycle_open", "Another cycle is already open.")
      : fail("cycle_status_not_changed", "Cycle status change failed.");
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: `cycle.${status}`,
      entityType: "investment_cycle",
      entityId: cycleId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin/cycles");
  return ok(`Cycle is now ${status}.`, { cycleId, status });
}

/** Publishes a new, immutable, legally approved agreement version. */
export async function createAgreementVersion(
  ctx: AdminCtx,
  input: AgreementVersionInput,
): Promise<CommandResult<{ version: string; contentHash: string }>> {
  const now = new Date().toISOString();
  const admin = ctx.db;
  const contentHash = createHash("sha256").update(input.template).digest("hex");
  const { error } = await admin.from("agreement_versions").insert({
    version: input.version,
    title: input.title,
    template_markdown: input.template,
    content_hash: contentHash,
    is_legally_approved: true,
    approved_by: ctx.userId,
    approved_at: now,
    published_at: now,
  });
  if (error)
    return fail("agreement_not_published", "Agreement publication failed.");
  revalidatePath("/admin/cycles");
  return ok("Immutable agreement version published.", {
    version: input.version,
    contentHash,
  });
}

/** Sets who is copied on maturity emails and whether that is switched on. */
export async function saveMaturityEmailSettings(
  ctx: AdminCtx,
  input: MaturityEmailSettingsInput,
): Promise<CommandResult<{ contacts: string[]; enabled: boolean }>> {
  const contacts = [...new Set(input.contacts)];
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { error } = await admin.rpc("update_maturity_email_settings", {
    p_admin_id: ctx.userId,
    p_admin_aal2: aal2,
    p_contacts: contacts,
    p_enabled: input.enabled,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "maturity_email_settings_not_updated",
      "Maturity email contacts could not be updated.",
    );
  revalidatePath("/admin/settings");
  return ok("Maturity email contacts updated.", {
    contacts,
    enabled: input.enabled,
  });
}

/** Marks a maturity email whose team copy was missed as reviewed. */
export async function resolveMaturityCcReview(
  ctx: AdminCtx,
  input: JobInput,
): Promise<CommandResult<{ jobId: string }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { error } = await admin.rpc("resolve_maturity_cc_review", {
    p_admin_id: ctx.userId,
    p_job_id: input.jobId,
    p_admin_aal2: aal2,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail("cc_review_not_cleared", "CC review could not be cleared.");
  revalidatePath("/admin/jobs");
  return ok("CC review marked complete.", { jobId: input.jobId });
}

/** Queues a failed, dead or deferred job for one more attempt. */
export async function retryJob(
  ctx: AdminCtx,
  input: JobInput,
): Promise<CommandResult<{ jobId: string }>> {
  const { jobId } = input;
  const admin = ctx.db;
  const { data: job, error } = await admin
    .from("jobs")
    .update({
      status: "pending",
      available_at: new Date().toISOString(),
      locked_at: null,
      last_error_code: null,
    })
    .eq("id", jobId)
    .or(
      `status.in.(failed,dead),and(status.eq.pending,last_error_code.in.(${EMAIL_DEFERRAL_CODES.join(",")}))`,
    )
    .select("id,kind,entity_id,status")
    .maybeSingle();
  if (error) return fail("job_retry_failed", "Job retry failed");
  // The database never re-queues a stale maturity confirmation.
  if (!job || job.status !== "pending")
    return fail("job_not_retryable", "Job is no longer eligible for retry");
  // Retrying a receipt generation reuses the same receipt number: reset the
  // row to generating so the worker rebuilds the same document.
  if (job?.kind === "generate_receipt_pdf" && job.entity_id) {
    await admin
      .from("investment_receipts")
      .update({ pdf_status: "generating", last_error_code: null })
      .eq("id", job.entity_id)
      .eq("pdf_status", "failed");
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "job.retried",
      entityType: "job",
      entityId: jobId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin/jobs");
  return ok("Job queued for another attempt.", { jobId });
}

// Audited recovery for deliveries blocked by the 24h idempotency guard.
// Either the provider send is confirmed (mark delivered) or a fresh send is
// authorized (clears the first-send timestamp so the next attempt re-keys
// the guard instead of bouncing straight back to dead).
export async function reconcileJobDelivery(
  ctx: AdminCtx,
  input: JobReconciliationInput,
): Promise<
  CommandResult<{ jobId: string; outcome: JobReconciliationInput["outcome"] }>
> {
  const { jobId, outcome } = input;
  const notes = input.notes ?? "";
  const admin = ctx.db;
  const { data: job } = await admin
    .from("jobs")
    .select("id,status,last_error_code")
    .eq("id", jobId)
    .maybeSingle();
  if (
    !job ||
    !["failed", "dead"].includes(job.status) ||
    job.last_error_code !== "NEEDS_RECONCILIATION"
  )
    return fail(
      "job_not_awaiting_reconciliation",
      "Job is not awaiting reconciliation",
    );
  if (outcome === "confirmed_delivered") {
    const { error } = await admin
      .from("jobs")
      .update({
        status: "succeeded",
        completed_at: new Date().toISOString(),
        last_error_code: null,
      })
      .eq("id", jobId);
    if (error) return fail("reconciliation_failed", "Reconciliation failed");
  } else {
    const { data: resent, error } = await admin
      .from("jobs")
      .update({
        status: "pending",
        available_at: new Date().toISOString(),
        locked_at: null,
        last_error_code: null,
        first_send_attempt_at: null,
      })
      .eq("id", jobId)
      .select("status")
      .maybeSingle();
    if (error) return fail("reconciliation_failed", "Reconciliation failed");
    // The database never re-queues a stale maturity confirmation.
    if (resent?.status !== "pending")
      return fail("job_not_resendable", "Job is no longer eligible for resend");
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "job.delivery_reconciled",
      entityType: "job",
      entityId: jobId,
      requestId: ctx.newRequestId(),
      metadata: { outcome, notes: notes || null },
    }),
  );
  revalidatePath("/admin/jobs");
  return ok(
    outcome === "confirmed_delivered"
      ? "Delivery confirmed. The job is marked as sent."
      : "Resend authorized. The email is queued again.",
    { jobId, outcome },
  );
}

/**
 * Sends the welcome campaign's test email to the administrator's own verified
 * primary address and records it. Sends one email directly, outside the queue.
 */
export async function sendPartnerPortalWelcomeTest(
  ctx: AdminCtx,
): Promise<CommandResult<{ sentTo: string }>> {
  const admin = ctx.db;
  const { data: campaign } = await admin
    .from("email_campaigns")
    .select("status")
    .eq("campaign_key", "partner_portal_welcome_2026")
    .maybeSingle();
  if (campaign?.status && campaign.status !== "draft")
    return fail(
      "campaign_test_already_sent",
      "The campaign test has already been sent.",
    );

  const { data: recipient } = await admin
    .from("account_emails")
    .select("email")
    .eq("user_id", ctx.userId)
    .eq("is_primary", true)
    .not("verified_at", "is", null)
    .maybeSingle();
  if (!recipient?.email)
    return fail(
      "verified_primary_email_missing",
      "Your verified primary email could not be found.",
    );

  try {
    const messageId = await sendTransactionalEmail({
      to: recipient.email,
      template: "portal_announcement",
      actionUrl: getPublicEnv().NEXT_PUBLIC_APP_URL,
      idempotencyKey: "ourmu-portal-announcement-test-v1",
    });
    if (!messageId) throw new Error("EMAIL_PROVIDER_MESSAGE_ID_MISSING");
    const aal2 = await ctx.mfa();
    const { error } = await admin.rpc("mark_partner_portal_welcome_test_sent", {
      p_admin_id: ctx.userId,
      p_provider_message_id: messageId,
      p_admin_aal2: aal2,
      p_request_id: ctx.newRequestId(),
    });
    if (error)
      return fail(
        "campaign_test_not_recorded",
        "The test email was sent, but its status could not be recorded. Refresh and retry safely.",
      );
    revalidatePath("/admin/announcements");
    return ok(
      `Test email sent to your verified admin address (${recipient.email}).`,
      { sentTo: recipient.email },
    );
  } catch {
    return fail(
      "campaign_test_not_sent",
      "Test email could not be sent. Check the Resend setup and try again.",
    );
  }
}

/**
 * Releases the welcome campaign: one queued email per recipient, for the
 * audience count the administrator reviewed. Cannot be undone.
 */
export async function releasePartnerPortalWelcomeCampaign(
  ctx: AdminCtx,
  input: CampaignReleaseInput,
): Promise<CommandResult<{ campaign: Json }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { data, error } = await admin.rpc(
    "release_partner_portal_welcome_campaign",
    {
      p_admin_id: ctx.userId,
      p_admin_aal2: aal2,
      p_expected_count: input.expectedCount,
      p_request_id: ctx.newRequestId(),
    },
  );
  if (error) {
    return error.message.includes("recipient count changed")
      ? fail(
          "campaign_audience_changed",
          "The audience changed since preview. Refresh and review the updated count.",
        )
      : error.message.includes("test before release")
        ? fail(
            "campaign_test_required",
            "Send the test email before releasing the campaign.",
          )
        : fail(
            "campaign_not_released",
            "The campaign could not be released. Refresh to check its current status.",
          );
  }
  revalidatePath("/admin/announcements");
  return ok("Campaign queued.", { campaign: data });
}

/** Accepts a staged production import and enables its reconciled records. */
export async function acceptPartnerImport(
  ctx: AdminCtx,
  input: ImportAcceptanceInput,
): Promise<CommandResult<{ batchId: string; result: Json }>> {
  const aal2 = await ctx.mfa();
  const admin = ctx.db;
  const { data, error } = await admin.rpc("accept_partner_import", {
    p_admin_id: ctx.userId,
    p_batch_id: input.batchId,
    p_confirmation: input.confirmation,
    p_admin_aal2: aal2,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "import_not_accepted",
      "Import acceptance failed. No access was enabled.",
    );
  revalidatePath("/admin/imports");
  revalidatePath("/admin/partners");
  revalidatePath("/admin/investments");
  revalidatePath("/admin/cycles");
  return ok("Import accepted and reconciled records enabled.", {
    batchId: input.batchId,
    result: data,
  });
}

/**
 * Creates (or reuses) a login for a legacy partner and links their history to
 * it. Sends no email.
 */
export async function claimLegacyPartner(
  ctx: AdminCtx,
  input: LegacyPartnerLinkInput,
): Promise<CommandResult<{ partnerId: string; userId: string }>> {
  if (!(await ctx.mfa()))
    return fail("aal2_required", "A current AAL2 session is required.");
  const admin = ctx.db;
  const { data: party } = await admin
    .from("legacy_partner_identities")
    .select("canonical_name,profile_id")
    .eq("id", input.partnerId)
    .single();
  if (!party || party.profile_id)
    return fail(
      "legacy_partner_unavailable",
      "This legacy partner is unavailable or already linked.",
    );
  let authUserId: string | undefined;
  const created = await admin.auth.admin.createUser({
    email: input.email,
    email_confirm: false,
    user_metadata: { legal_name: party.canonical_name },
  });
  authUserId = created.data.user?.id;
  if (created.error || !authUserId) {
    const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    authUserId = listed.data.users.find(
      (user) => user.email?.toLowerCase() === input.email,
    )?.id;
  }
  if (!authUserId)
    return fail(
      "login_not_created",
      "The login account could not be created or safely reused.",
    );
  const { error } = await admin.rpc("link_legacy_partner", {
    p_admin_id: ctx.userId,
    p_legacy_partner_id: input.partnerId,
    p_auth_user_id: authUserId,
    p_email: input.email,
    p_phone: input.phone ?? "",
    p_confirmation: input.confirmation,
    p_admin_aal2: true,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return fail(
      "legacy_history_not_linked",
      "The account exists but the legacy history was not linked.",
    );
  revalidatePath("/admin/partners");
  return ok("Legacy history linked. No email was sent automatically.", {
    partnerId: input.partnerId,
    userId: authUserId,
  });
}
