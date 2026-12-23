import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { withChannel } from "@/lib/commands/audit";
import type { AdminCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { audit, requestId, toBytea } from "@/lib/db";
import { sendTransactionalEmail } from "@/lib/email/send";
import { getServerEnv } from "@/lib/env";
import {
  encryptNin,
  fingerprintRequestValue,
  newInviteToken,
} from "@/lib/security/crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import type { applicationSchema, invitationSchema } from "@/lib/validation";

import type {
  ApplicationDecisionInput,
  InvitationIdInput,
} from "@/lib/commands/applications.input";

export { applicationSchema as applicationInput } from "@/lib/validation";
export {
  applicationDecisionInput,
  invitationIdInput,
  invitationInput,
} from "@/lib/commands/applications.input";

// Commands behind src/actions/applications.ts.

/**
 * Stores an invited person's application. The applicant has no account, so
 * there is no context: the invitation token is the only authority, and it
 * arrives as its own argument (the Server Action binds it from the page URL,
 * never from a form field). Deliberately not offered as an MCP tool.
 */
export async function submitApplication(
  token: string,
  input: z.infer<typeof applicationSchema>,
): Promise<CommandResult> {
  const admin = createAdminClient();
  const envelope = encryptNin(input.nin);
  const applicationId = requestId();
  const { error } = await admin.rpc("submit_partner_application", {
    p_token_hash: toBytea(fingerprintRequestValue("invite", token)),
    p_application: {
      id: applicationId,
      legal_name: input.legalName,
      email: input.email,
      phone: input.phone,
      date_of_birth: input.dateOfBirth,
      address: input.address,
      district: input.district,
      country: input.country,
      privacy_policy_version: getServerEnv().LEGAL_PRIVACY_VERSION,
    },
    p_identity: {
      nin_ciphertext: toBytea(envelope.ciphertext),
      nin_iv: toBytea(envelope.iv),
      nin_auth_tag: toBytea(envelope.authTag),
      nin_fingerprint: toBytea(envelope.fingerprint),
      nin_last_four: envelope.lastFour,
      key_version: envelope.keyVersion,
    },
  });
  if (error) {
    if (error.code === "23505")
      return fail(
        "application_in_progress",
        "An application is already in progress for these details or identity.",
      );
    if (error.code === "P0001")
      return fail(
        "invitation_unavailable",
        "This application link is invalid or no longer available.",
      );
    return fail(
      "application_not_secured",
      "The application could not be secured. Please try again later.",
      { retryable: true },
    );
  }
  await audit({
    action: "application.submitted",
    entityType: "investor_application",
    entityId: applicationId,
    requestId: requestId(),
  });
  return ok(
    "Application received. OURMU staff will contact you after offline verification.",
  );
}

const INVITATION_TTL_MS = 7 * 86_400_000;

/** Invites one email address to apply and emails the one-time link. */
export async function createInvitation(
  ctx: AdminCtx,
  input: z.infer<typeof invitationSchema>,
): Promise<CommandResult<{ invitationId: string }>> {
  const token = newInviteToken();
  const admin = ctx.db;
  const id = ctx.newRequestId();
  const { data, error } = await admin
    .from("application_invitations")
    .insert({
      invited_email: input.email,
      token_hash: toBytea(token.hash),
      expires_at: new Date(Date.now() + INVITATION_TTL_MS).toISOString(),
      issued_by: ctx.userId,
    })
    .select("id")
    .single();
  if (error || !data)
    return fail(
      "invitation_not_issued",
      "The invitation could not be issued.",
    );
  const env = getServerEnv();
  const url = `${env.NEXT_PUBLIC_APP_URL}/apply/${token.token}`;
  const manualDelivery =
    env.ALLOW_MANUAL_TEST_LINKS === "true" && !env.RESEND_API_KEY;
  try {
    if (!manualDelivery)
      await sendTransactionalEmail({
        to: input.email,
        template: "application_invitation",
        actionUrl: url,
      });
    await audit(
      withChannel(ctx, {
        actorId: ctx.userId,
        action: "invitation.issued",
        entityType: "application_invitation",
        entityId: data.id,
        requestId: id,
        metadata: { delivery: manualDelivery ? "manual_test" : "email" },
      }),
    );
  } catch {
    await admin
      .from("application_invitations")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", data.id);
    revalidatePath("/admin/applications");
    return fail(
      "invitation_email_failed",
      "Email delivery failed. The unused link was revoked; reissue when email is configured.",
    );
  }
  revalidatePath("/admin/applications");
  return ok(
    manualDelivery
      ? "Invitation created for controlled testing. The raw token was not stored."
      : "Invitation sent. The raw token was not stored.",
    { invitationId: data.id },
    // The raw link is for the administrator's browser only, in manual test mode.
    manualDelivery
      ? {
          webOnly: {
            sensitiveAction: {
              url,
              label: "Open or copy the one-time application link",
            },
          },
        }
      : {},
  );
}

/** Revokes an invitation that has not been used. */
export async function revokeInvitation(
  ctx: AdminCtx,
  input: InvitationIdInput,
): Promise<CommandResult<{ invitationId: string }>> {
  const { invitationId } = input;
  const admin = ctx.db;
  const { error } = await admin
    .from("application_invitations")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", invitationId)
    .is("used_at", null);
  if (error)
    return fail(
      "invitation_not_revoked",
      "Invitation revocation failed. Please try again.",
      { retryable: true },
    );
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "invitation.revoked",
      entityType: "application_invitation",
      entityId: invitationId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin/applications");
  return ok("Invitation revoked.", { invitationId });
}

/**
 * Replaces an unused invitation: the old link is revoked and a new one is
 * emailed to the same address.
 */
export async function reissueInvitation(
  ctx: AdminCtx,
  input: InvitationIdInput,
): Promise<CommandResult<{ invitationId: string; supersedesId: string }>> {
  const admin = ctx.db;
  const { data: prior } = await admin
    .from("application_invitations")
    .select("id,invited_email,used_at")
    .eq("id", input.invitationId)
    .single();
  if (!prior || prior.used_at)
    return fail(
      "invitation_not_reissuable",
      "Only unused invitations can be reissued.",
    );

  const token = newInviteToken();
  const now = new Date().toISOString();
  const { error: revokeError } = await admin
    .from("application_invitations")
    .update({ revoked_at: now })
    .eq("id", prior.id)
    .is("used_at", null);
  if (revokeError)
    return fail(
      "previous_invitation_not_revoked",
      "The previous invitation could not be revoked. Please try again.",
      { retryable: true },
    );
  revalidatePath("/admin/applications");
  const { data: replacement, error } = await admin
    .from("application_invitations")
    .insert({
      invited_email: prior.invited_email,
      token_hash: toBytea(token.hash),
      expires_at: new Date(Date.now() + INVITATION_TTL_MS).toISOString(),
      issued_by: ctx.userId,
      supersedes_id: prior.id,
    })
    .select("id")
    .single();
  if (error || !replacement)
    return fail(
      "invitation_not_reissued",
      "Invitation reissue failed. Please try again.",
    );

  try {
    await sendTransactionalEmail({
      to: prior.invited_email,
      template: "application_invitation",
      actionUrl: `${getServerEnv().NEXT_PUBLIC_APP_URL}/apply/${token.token}`,
    });
  } catch {
    await admin
      .from("application_invitations")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", replacement.id);
    return fail(
      "invitation_email_failed",
      "The replacement was revoked because email delivery failed. Please reissue when email delivery is available.",
    );
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "invitation.reissued",
      entityType: "application_invitation",
      entityId: replacement.id,
      requestId: ctx.newRequestId(),
      metadata: { supersedes_id: prior.id },
    }),
  );
  revalidatePath("/admin/applications");
  return ok("Invitation reissued. The new link expires after seven days.", {
    invitationId: replacement.id,
    supersedesId: prior.id,
  });
}

/**
 * A client that can ask Supabase Auth to email a sign-in link. The web passes
 * its session client, as the action always did; a tool passes a client with
 * no session. Neither is the service-role client: the request must go through
 * the public sign-in endpoint so Auth's own sending limits apply.
 */
export type SignInLinkClient = () => Promise<{
  auth: {
    signInWithOtp(credentials: {
      email: string;
      options: { shouldCreateUser: boolean; emailRedirectTo: string };
    }): Promise<unknown>;
  };
}>;

/**
 * Approves a submitted application: creates the partner's sign-in and
 * profile, records the review and requests their first sign-in link.
 */
export async function approveApplication(
  ctx: AdminCtx,
  input: ApplicationDecisionInput,
  options: { signInLinkClient: SignInLinkClient },
): Promise<
  CommandResult<{
    applicationId: string;
    userId: string | null;
    alreadyApproved: boolean;
  }>
> {
  const { applicationId, verificationReference } = input;
  const notes = input.notes ?? "";
  const admin = ctx.db;
  const { data: application } = await admin
    .from("investor_applications")
    .select(
      "id,status,auth_user_id,legal_name,email,phone,date_of_birth,address,district,country",
    )
    .eq("id", applicationId)
    .single();
  if (!application)
    return fail("application_not_found", "Application not found.");
  if (application.status === "approved")
    return ok("This application is already approved.", {
      applicationId,
      userId: application.auth_user_id,
      alreadyApproved: true,
    });
  if (application.status !== "submitted")
    return fail(
      "application_not_submitted",
      "Only submitted applications may be approved.",
    );
  let userId = application.auth_user_id as string | null;
  if (!userId) {
    const { data, error } = await admin.auth.admin.createUser({
      email: application.email,
      email_confirm: true,
    });
    if (error || !data.user)
      return fail(
        "auth_user_not_created",
        "The Supabase user could not be created.",
      );
    userId = data.user.id;
  }
  const now = new Date().toISOString();
  const { error: profileError } = await admin.from("profiles").upsert({
    id: userId,
    role: "investor",
    access_status: "active",
    legal_name: application.legal_name,
    email: application.email,
    phone: application.phone,
    date_of_birth: application.date_of_birth,
    address: application.address,
    district: application.district,
    country: application.country,
    kyc_status: "verified",
    kyc_verified_at: now,
  });
  if (profileError)
    return fail(
      "profile_not_created",
      "The partner profile could not be created.",
    );
  const { error } = await admin.rpc("review_partner_application", {
    p_application_id: applicationId,
    p_admin_id: ctx.userId,
    p_decision: "approved",
    p_user_id: userId,
    p_reference: verificationReference,
    p_notes: notes || null,
  });
  if (error)
    return fail("approval_not_finalized", "Approval could not be finalized.");
  const env = getServerEnv();
  const redirectTo = `${env.NEXT_PUBLIC_APP_URL}/auth/confirm`;
  const manualLinkMode =
    env.ALLOW_MANUAL_TEST_LINKS === "true" && !env.RESEND_API_KEY;
  let manualMagicLink: string | undefined;
  if (manualLinkMode) {
    const { data: linkData, error: linkError } =
      await admin.auth.admin.generateLink({
        type: "magiclink",
        email: application.email,
        options: { redirectTo },
      });
    if (!linkError) manualMagicLink = linkData.properties.action_link;
  } else {
    const supabase = await options.signInLinkClient();
    await supabase.auth.signInWithOtp({
      email: application.email,
      options: {
        shouldCreateUser: false,
        emailRedirectTo: redirectTo,
      },
    });
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "application.approved",
      entityType: "investor_application",
      entityId: applicationId,
      requestId: ctx.newRequestId(),
      metadata: { user_id: userId },
    }),
  );
  revalidatePath("/admin/applications");
  return ok(
    manualMagicLink
      ? "Application approved. Use the one-time test sign-in link below."
      : manualLinkMode
        ? "Application approved, but a test sign-in link could not be generated."
        : "Application approved and the first magic link requested.",
    { applicationId, userId, alreadyApproved: false },
    // The raw sign-in link is for the administrator's browser only.
    manualMagicLink
      ? {
          webOnly: {
            sensitiveAction: {
              url: manualMagicLink,
              label: "Open or copy the test sign-in link",
            },
          },
        }
      : {},
  );
}

/**
 * Rejects an application. The applicant's encrypted national ID material is
 * erased at once and cannot be restored.
 */
export async function rejectApplication(
  ctx: AdminCtx,
  input: ApplicationDecisionInput,
): Promise<CommandResult<{ applicationId: string }>> {
  const { applicationId } = input;
  const notes = input.notes ?? "";
  const admin = ctx.db;
  const { error } = await admin.rpc("review_partner_application", {
    p_application_id: applicationId,
    p_admin_id: ctx.userId,
    p_decision: "rejected",
    p_user_id: null,
    p_reference: input.verificationReference,
    p_notes: notes || null,
  });
  if (error)
    return fail("rejection_not_recorded", "Rejection could not be recorded.");
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "application.rejected",
      entityType: "investor_application",
      entityId: applicationId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/admin/applications");
  return ok(
    "Application rejected; encrypted NIN material was erased immediately.",
    { applicationId },
  );
}
