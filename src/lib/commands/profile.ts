import { revalidatePath } from "next/cache";
import type { z } from "zod";

import { withChannel } from "@/lib/commands/audit";
import type { InvestorCtx } from "@/lib/commands/context";
import {
  EFFECT_SIGN_OUT_EVERYWHERE,
  fail,
  ok,
  type CommandFailure,
  type CommandResult,
} from "@/lib/commands/result";
import { audit, toBytea } from "@/lib/db";
import { sendTransactionalEmail } from "@/lib/email/send";
import { getPublicEnv } from "@/lib/env";
import {
  fingerprintRequestValue,
  newAccountEmailToken,
} from "@/lib/security/crypto";
import type { nextOfKinSchema } from "@/lib/validation";

import {
  emailContactIdInput,
  emailContactInput,
  primaryEmailConfirmationInput,
  type AccountClosureInput,
  type EmailContactIdInput,
  type EmailContactInput,
  type PrimaryEmailConfirmationInput,
  type Unchecked,
} from "@/lib/commands/profile.input";

export {
  accountClosureInput,
  emailContactIdInput,
  emailContactInput,
  nextOfKinInput,
  primaryEmailConfirmationInput,
} from "@/lib/commands/profile.input";

// Commands behind src/actions/profile.ts.
//
// The six email-contact commands change where sign-in links go, so each one
// first asks `ctx.sessionFresh()`: on the web, a sign-in within the last ten
// minutes (and two-factor for an administrator); for an agent, the emailed
// code for this very call. They check their own input after that, so a form
// gets its refusals in the order it always did.

async function sendAccountEmailVerification(email: string, token: string) {
  const url = new URL("/auth/email/verify", getPublicEnv().NEXT_PUBLIC_APP_URL);
  url.searchParams.set("token", token);
  await sendTransactionalEmail({
    to: email,
    template: "account_email_verification",
    actionUrl: url.toString(),
    detail:
      "Confirm this address before it can receive account messages or be used to sign in.",
  });
}

async function sendPrimaryEmailChangeVerification(email: string, token: string) {
  const url = new URL(
    "/profile/emails/confirm",
    getPublicEnv().NEXT_PUBLIC_APP_URL,
  );
  url.searchParams.set("token", token);
  await sendTransactionalEmail({
    to: email,
    template: "primary_email_change_verification",
    actionUrl: url.toString(),
    detail:
      "Opening this link alone changes nothing. Open it while signed in, review the change, and choose Confirm to make this address your primary email. The link expires in 24 hours and stops working once used.",
  });
}

const PRIMARY_EMAIL_CHANGE_REQUEST_TTL_MS = 24 * 60 * 60 * 1000;

type PrimaryChangeRequest = {
  id: string;
  user_id: string;
  new_email: string;
  mode: "new_address" | "promote_alias";
  account_email_id: string | null;
  expires_at: string | null;
  confirmed_at: string | null;
  finalized_at: string | null;
};

function primaryChangePendingMessage(email: string) {
  return `A change to ${email} is already pending. Use the link already sent to that address, or wait for it to expire before starting another.`;
}

function authEmailConflictMessage(message: string) {
  return /already|exist|taken|in use|duplicate/i.test(message);
}

/** Primary email changes are for partner accounts; administrators are refused. */
export function partnerAccountsOnly(ctx: InvestorCtx): CommandFailure | null {
  return ctx.profile.role !== "investor"
    ? fail(
        "partner_accounts_only",
        "Primary email changes are available for partner accounts.",
      )
    : null;
}

const STALE_SESSION_MESSAGE =
  "Use a fresh sign-in link, then try again within 10 minutes.";

function staleSession(message = STALE_SESSION_MESSAGE) {
  return fail("fresh_sign_in_required", message);
}

/**
 * Starts a change of the caller's primary email to a new address: a
 * confirmation link is emailed there, and nothing changes until it is
 * confirmed.
 */
export async function requestPrimaryEmailChange(
  ctx: InvestorCtx,
  input: Unchecked<EmailContactInput>,
): Promise<CommandResult<{ requestId: string; email: string; resent: boolean }>> {
  const refused = partnerAccountsOnly(ctx);
  if (refused) return refused;
  if (!(await ctx.sessionFresh("investor"))) return staleSession();
  const parsed = emailContactInput.safeParse(input);
  if (!parsed.success)
    return fail("invalid_email", "Enter a valid email address.");
  const email = parsed.data.email;

  const admin = ctx.db;
  const { data: contacts } = await admin
    .from("account_emails")
    .select("id,email,is_primary")
    .eq("user_id", ctx.userId);
  if ((contacts ?? []).some((item) => item.is_primary && item.email === email))
    return fail(
      "already_primary",
      "That address is already your primary email.",
    );
  if ((contacts ?? []).some((item) => !item.is_primary && item.email === email))
    return fail(
      "already_a_contact",
      "That address is already one of your contacts. Use “Make primary” to promote it.",
    );
  const [{ data: taken }, { data: profileTaken }] = await Promise.all([
    admin.from("account_emails").select("id").eq("email", email).maybeSingle(),
    admin
      .from("profiles")
      .select("id")
      .eq("email", email)
      .neq("id", ctx.userId)
      .maybeSingle(),
  ]);
  if (taken || profileTaken)
    return fail(
      "email_linked_elsewhere",
      "That email address is already linked to another account.",
    );

  const { data: activeRequest } = await admin
    .from("primary_email_change_requests")
    .select("id,new_email,mode,confirmed_at,finalized_at,expires_at")
    .eq("user_id", ctx.userId)
    .is("finalized_at", null)
    .order("requested_at", { ascending: false })
    .limit(1)
    .maybeSingle<PrimaryChangeRequest>();
  let active = activeRequest;
  if (active?.expires_at && new Date(active.expires_at).getTime() <= Date.now()) {
    const { error: pruneError } = await admin
      .from("primary_email_change_requests")
      .delete()
      .eq("id", active.id)
      .eq("user_id", ctx.userId)
      .is("finalized_at", null)
      .lte("expires_at", new Date().toISOString());
    if (pruneError)
      return fail(
        "expired_request_not_cleared",
        "The expired change request could not be cleared. Please try again.",
        { retryable: true },
      );
    active = null;
  }
  if (active && active.new_email === email && !active.confirmed_at) {
    // Same address, still unverified: rotate the token so a lost mailbox
    // message can be replaced without creating another pending request.
    const { token, hash } = newAccountEmailToken();
    const { error } = await admin
      .from("primary_email_change_requests")
      .update({
        token_hash: toBytea(hash),
        expires_at: new Date(
          Date.now() + PRIMARY_EMAIL_CHANGE_REQUEST_TTL_MS,
        ).toISOString(),
      })
      .eq("id", active.id)
      .eq("user_id", ctx.userId)
      .is("finalized_at", null)
      .is("confirmed_at", null);
    if (error)
      return fail(
        "change_request_not_prepared",
        "The change request could not be prepared.",
      );
    try {
      await sendPrimaryEmailChangeVerification(email, token);
    } catch {
      return fail(
        "verification_email_failed",
        "The verification email could not be sent. Please try again.",
      );
    }
    await audit(
      withChannel(ctx, {
        actorId: ctx.userId,
        action: "account_email.primary_change_resent",
        entityType: "primary_email_change_request",
        entityId: active.id,
        requestId: ctx.newRequestId(),
      }),
    );
    revalidatePath("/profile");
    return ok(
      "A new confirmation link was sent. Nothing changes until you open it and confirm.",
      { requestId: active.id, email, resent: true },
    );
  }
  if (active) {
    return active.confirmed_at
      ? fail(
          "change_already_verified",
          "That address is already verified. Open your confirmation link again to complete the change.",
        )
      : fail(
          "change_already_pending",
          primaryChangePendingMessage(active.new_email),
        );
  }

  const { token, hash } = newAccountEmailToken();
  const { data, error } = await admin
    .from("primary_email_change_requests")
    .insert({
      user_id: ctx.userId,
      new_email: email,
      mode: "new_address",
      token_hash: toBytea(hash),
      expires_at: new Date(
        Date.now() + PRIMARY_EMAIL_CHANGE_REQUEST_TTL_MS,
      ).toISOString(),
    })
    .select("id")
    .single();
  if (error || !data)
    return error?.code === "23505"
      ? fail(
          "change_already_pending",
          "A change is already pending. Use the link already sent before starting another.",
        )
      : fail(
          "change_request_not_created",
          "The change request could not be created.",
        );
  try {
    await sendPrimaryEmailChangeVerification(email, token);
  } catch {
    await admin
      .from("primary_email_change_requests")
      .delete()
      .eq("id", data.id)
      .eq("user_id", ctx.userId);
    // The new request was removed again: nothing changed.
    return fail(
      "verification_email_failed",
      "The verification email could not be sent. Please try again.",
      { retryable: true },
    );
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "account_email.primary_change_requested",
      entityType: "primary_email_change_request",
      entityId: data.id,
      requestId: ctx.newRequestId(),
      metadata: { mode: "new_address" },
    }),
  );
  revalidatePath("/profile");
  return ok(
    "Check the new mailbox for a confirmation link. Nothing changes until you open it and confirm.",
    { requestId: data.id, email, resent: false },
  );
}

/** Makes one of the caller's verified additional emails their primary email. */
export async function promoteAdditionalEmail(
  ctx: InvestorCtx,
  input: Unchecked<EmailContactIdInput>,
): Promise<CommandResult<{ email: string }>> {
  const refused = partnerAccountsOnly(ctx);
  if (refused) return refused;
  if (!(await ctx.sessionFresh("investor"))) return staleSession();
  const id = emailContactIdInput.safeParse(input);
  if (!id.success)
    return fail("email_unavailable", "The email address is unavailable.");
  const admin = ctx.db;
  const { data: contact } = await admin
    .from("account_emails")
    .select("id,email,is_primary,verified_at")
    .eq("id", id.data.emailId)
    .eq("user_id", ctx.userId)
    .maybeSingle();
  if (!contact || contact.is_primary || !contact.verified_at)
    return fail(
      "email_not_verified_contact",
      "Only verified additional emails can be made primary.",
    );
  const { data: active } = await admin
    .from("primary_email_change_requests")
    .select("id,new_email")
    .eq("user_id", ctx.userId)
    .is("finalized_at", null)
    .order("requested_at", { ascending: false })
    .limit(1)
    .maybeSingle<PrimaryChangeRequest>();
  if (active)
    return fail(
      "change_already_pending",
      primaryChangePendingMessage(active.new_email),
    );

  // Pre-confirmed: the deliberate button press plus the fresh session above
  // (for an agent, the emailed code) is the confirmation. The database
  // trigger completes the swap atomically with the Auth update below.
  const { data: request, error: requestError } = await admin
    .from("primary_email_change_requests")
    .insert({
      user_id: ctx.userId,
      new_email: contact.email,
      mode: "promote_alias",
      account_email_id: contact.id,
      confirmed_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (requestError || !request)
    return requestError?.code === "23505"
      ? fail(
          "change_already_pending",
          "A change is already pending. Use the link already sent before starting another.",
        )
      : fail(
          "primary_email_not_changed",
          "The primary email could not be changed.",
        );
  const { error: authError } = await admin.auth.admin.updateUserById(
    ctx.userId,
    {
      email: contact.email,
      email_confirm: true,
    },
  );
  if (authError) {
    await admin
      .from("primary_email_change_requests")
      .delete()
      .eq("id", request.id)
      .eq("user_id", ctx.userId)
      .is("finalized_at", null);
    return authEmailConflictMessage(authError.message)
      ? fail(
          "email_linked_elsewhere",
          "That email address is already linked to another account.",
        )
      : fail(
          "primary_email_not_changed",
          "The primary email could not be changed. Your existing primary still works.",
        );
  }
  const [{ data: finalized }, { data: current }] = await Promise.all([
    admin
      .from("primary_email_change_requests")
      .select("finalized_at")
      .eq("id", request.id)
      .maybeSingle(),
    admin.from("profiles").select("email").eq("id", ctx.userId).maybeSingle(),
  ]);
  if (!finalized?.finalized_at || current?.email !== contact.email)
    return fail(
      "change_not_completed",
      "The change could not be completed. If your sign-in still uses the old address, contact support.",
    );
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "account_email.primary_change_confirmed",
      entityType: "primary_email_change_request",
      entityId: request.id,
      requestId: ctx.newRequestId(),
      metadata: { mode: "promote_alias" },
    }),
  );
  revalidatePath("/profile");
  return ok(
    `Your primary email is now ${contact.email}. The previous address remains as a verified contact.`,
    { email: contact.email },
  );
}

/**
 * Completes a change of primary email with the token from the link that was
 * emailed to the new address.
 */
export async function confirmPrimaryEmailChange(
  ctx: InvestorCtx,
  input: Unchecked<PrimaryEmailConfirmationInput>,
): Promise<CommandResult<{ email: string }>> {
  const refused = partnerAccountsOnly(ctx);
  if (refused) return refused;
  if (!(await ctx.sessionFresh("investor")))
    return staleSession(
      "Use a fresh sign-in link, then open the confirmation link again within 10 minutes.",
    );
  const parsed = primaryEmailConfirmationInput.safeParse(input);
  if (!parsed.success)
    return fail(
      "confirmation_link_invalid",
      "This confirmation link is invalid or has already been used.",
    );
  const rawToken = parsed.data.token;
  const admin = ctx.db;
  const hash = toBytea(fingerprintRequestValue("account-email", rawToken));
  const { data: request } = await admin
    .from("primary_email_change_requests")
    .select("id,user_id,new_email,mode,expires_at,confirmed_at,finalized_at")
    .eq("token_hash", hash)
    .maybeSingle<PrimaryChangeRequest>();
  if (!request || request.mode !== "new_address")
    return fail(
      "confirmation_link_invalid",
      "This confirmation link is invalid or has already been used.",
    );
  if (request.user_id !== ctx.userId)
    return fail(
      "confirmation_link_other_account",
      "This confirmation link belongs to a different account. Sign in with the requesting account to continue.",
    );
  if (request.finalized_at)
    return fail(
      "change_already_complete",
      "This change is already complete. Sign in with your primary email.",
    );
  if (request.expires_at && new Date(request.expires_at).getTime() <= Date.now())
    return fail(
      "confirmation_link_expired",
      "This confirmation link has expired. Request the change again for a new link.",
    );
  if (!request.confirmed_at) {
    const { error } = await admin
      .from("primary_email_change_requests")
      .update({ confirmed_at: new Date().toISOString() })
      .eq("id", request.id)
      .eq("user_id", ctx.userId)
      .is("finalized_at", null)
      .is("confirmed_at", null);
    if (error)
      return fail(
        "change_not_confirmed",
        "The change could not be confirmed. Please try again.",
        { retryable: true },
      );
    await audit(
      withChannel(ctx, {
        actorId: ctx.userId,
        action: "account_email.primary_change_confirmed",
        entityType: "primary_email_change_request",
        entityId: request.id,
        requestId: ctx.newRequestId(),
        metadata: { mode: "new_address" },
      }),
    );
  }
  // Re-check conflicts at confirmation time: the address may have been
  // claimed or added since the request was created.
  const [{ data: contact }, { data: profileTaken }] = await Promise.all([
    admin
      .from("account_emails")
      .select("id,user_id")
      .eq("email", request.new_email)
      .maybeSingle(),
    admin
      .from("profiles")
      .select("id")
      .eq("email", request.new_email)
      .neq("id", ctx.userId)
      .maybeSingle(),
  ]);
  if (profileTaken || (contact && contact.user_id !== ctx.userId))
    return fail(
      "email_linked_elsewhere",
      "That email address is already linked to another account.",
    );
  if (contact && contact.user_id === ctx.userId)
    return fail(
      "already_a_contact",
      "That address is already one of your contacts. Remove it there before retrying, or use “Make primary”.",
    );
  const { error: authError } = await admin.auth.admin.updateUserById(
    ctx.userId,
    {
      email: request.new_email,
      email_confirm: true,
    },
  );
  if (authError)
    return authEmailConflictMessage(authError.message)
      ? fail(
          "email_linked_elsewhere",
          "That email address is already linked to another account.",
        )
      : fail(
          "change_not_completed",
          "The change could not be completed. Your existing primary email still works.",
        );
  const [{ data: finalized }, { data: current }] = await Promise.all([
    admin
      .from("primary_email_change_requests")
      .select("finalized_at")
      .eq("id", request.id)
      .maybeSingle(),
    admin.from("profiles").select("email").eq("id", ctx.userId).maybeSingle(),
  ]);
  if (!finalized?.finalized_at || current?.email !== request.new_email)
    return fail(
      "change_not_completed",
      "The change could not be completed. If your sign-in still uses the old address, contact support.",
    );
  revalidatePath("/profile");
  return ok(
    `Your primary email is now ${request.new_email}. Sign-in links and notifications will arrive there.`,
    { email: request.new_email },
  );
}

/**
 * Adds an additional email contact to the caller's account and emails it a
 * one-hour verification link. The address stays inactive until verified.
 */
export async function addAccountEmail(
  ctx: InvestorCtx,
  input: Unchecked<EmailContactInput>,
): Promise<CommandResult<{ emailId: string; email: string }>> {
  if (!(await ctx.sessionFresh(ctx.profile.role))) return staleSession();
  const parsed = emailContactInput.safeParse(input);
  if (!parsed.success)
    return fail("invalid_email", "Enter a valid email address.");
  const email = parsed.data.email;

  const admin = ctx.db;
  const { token, hash } = newAccountEmailToken();
  const { data, error } = await admin
    .from("account_emails")
    .insert({
      user_id: ctx.userId,
      email,
      is_primary: false,
      verification_token_hash: toBytea(hash),
      verification_expires_at: new Date(
        Date.now() + 60 * 60 * 1000,
      ).toISOString(),
      verification_sent_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (error || !data)
    return error?.code === "23514"
      ? fail(
          "too_many_email_contacts",
          "You can add at most two additional email addresses.",
        )
      : fail("email_not_added", "That email address cannot be added.");
  try {
    await sendAccountEmailVerification(email, token);
  } catch {
    await admin
      .from("account_emails")
      .delete()
      .eq("id", data.id)
      .eq("user_id", ctx.userId);
    // The pending contact was removed again: nothing changed.
    return fail(
      "verification_email_failed",
      "The verification email could not be sent. Please try again.",
      { retryable: true },
    );
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "account_email.added",
      entityType: "account_email",
      entityId: data.id,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/profile");
  return ok("Verification sent. The address remains inactive until confirmed.", {
    emailId: data.id,
    email,
  });
}

/** Emails a new one-hour verification link to a pending additional email. */
export async function resendAccountEmailVerification(
  ctx: InvestorCtx,
  input: Unchecked<EmailContactIdInput>,
): Promise<CommandResult<{ emailId: string }>> {
  if (!(await ctx.sessionFresh(ctx.profile.role))) return staleSession();
  const id = emailContactIdInput.safeParse(input);
  if (!id.success)
    return fail("email_unavailable", "The email address is unavailable.");
  const emailId = id.data.emailId;
  const admin = ctx.db;
  const { data: contact } = await admin
    .from("account_emails")
    .select("email,verified_at,is_primary")
    .eq("id", emailId)
    .eq("user_id", ctx.userId)
    .maybeSingle();
  if (!contact || contact.is_primary || contact.verified_at)
    return fail(
      "email_not_pending",
      "Only pending additional emails can be resent.",
    );
  const { token, hash } = newAccountEmailToken();
  const { error } = await admin
    .from("account_emails")
    .update({
      verification_token_hash: toBytea(hash),
      verification_expires_at: new Date(
        Date.now() + 60 * 60 * 1000,
      ).toISOString(),
      verification_sent_at: new Date().toISOString(),
    })
    .eq("id", emailId)
    .eq("user_id", ctx.userId)
    .is("verified_at", null);
  if (error)
    return fail(
      "verification_email_not_prepared",
      "The verification email could not be prepared.",
    );
  try {
    await sendAccountEmailVerification(contact.email, token);
  } catch {
    return fail(
      "verification_email_failed",
      "The verification email could not be sent. Please try again.",
    );
  }
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "account_email.verification_resent",
      entityType: "account_email",
      entityId: emailId,
      requestId: ctx.newRequestId(),
    }),
  );
  return ok("A new one-hour verification link was sent.", { emailId });
}

/** Removes one of the caller's additional email contacts. */
export async function removeAccountEmail(
  ctx: InvestorCtx,
  input: Unchecked<EmailContactIdInput>,
): Promise<CommandResult<{ emailId: string }>> {
  if (!(await ctx.sessionFresh(ctx.profile.role))) return staleSession();
  const id = emailContactIdInput.safeParse(input);
  if (!id.success)
    return fail("email_unavailable", "The email address is unavailable.");
  const emailId = id.data.emailId;
  const admin = ctx.db;
  const { data, error } = await admin
    .from("account_emails")
    .delete()
    .eq("id", emailId)
    .eq("user_id", ctx.userId)
    .eq("is_primary", false)
    .select("id")
    .maybeSingle();
  if (error || !data)
    return fail(
      "primary_email_not_removable",
      "The primary email cannot be removed.",
    );
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "account_email.removed",
      entityType: "account_email",
      entityId: emailId,
      requestId: ctx.newRequestId(),
    }),
  );
  revalidatePath("/profile");
  return ok("The additional email was removed.", { emailId });
}

/** Saves the caller's next of kin (their beneficiary and estate contact). */
export async function saveNextOfKin(
  ctx: InvestorCtx,
  input: z.infer<typeof nextOfKinSchema>,
): Promise<CommandResult> {
  const admin = ctx.db;
  const { error } = await admin.from("next_of_kin").upsert(
    {
      user_id: ctx.userId,
      legal_name: input.legalName,
      relationship: input.relationship,
      phone: input.phone,
      email: input.email || null,
      address: input.address,
    },
    { onConflict: "user_id" },
  );
  if (error)
    return fail(
      "next_of_kin_not_saved",
      "Next-of-kin details could not be saved.",
    );
  await admin
    .from("profiles")
    .update({ onboarding_completed_at: new Date().toISOString() })
    .eq("id", ctx.userId);
  revalidatePath("/profile");
  revalidatePath("/dashboard");
  return ok("Next-of-kin details saved.");
}

/**
 * Asks for the caller's account to be closed. Access is disabled at once and
 * only staff can restore it. The caller must then end every session: the
 * success carries the sign-out effect.
 */
export async function requestAccountClosure(
  ctx: InvestorCtx,
  input: AccountClosureInput,
): Promise<CommandResult<{ closureRequestId: string }>> {
  const admin = ctx.db;
  const { data, error } = await admin
    .from("account_closure_requests")
    .insert({ user_id: ctx.userId, reason: input.reason || null })
    .select("id")
    .single();
  if (error || !data)
    return error?.code === "23505"
      ? fail(
          "closure_already_pending",
          "A closure request is already pending.",
        )
      : fail(
          "closure_not_submitted",
          "The closure request could not be submitted.",
        );
  await admin
    .from("profiles")
    .update({ access_status: "disabled" })
    .eq("id", ctx.userId);
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "account.closure_requested",
      entityType: "account_closure_request",
      entityId: data.id,
      requestId: ctx.newRequestId(),
    }),
  );
  return ok(
    "Access has been disabled and your closure request is awaiting staff resolution.",
    { closureRequestId: data.id },
    { effects: [EFFECT_SIGN_OUT_EVERYWHERE] },
  );
}
