import { z } from "zod";

import {
  applicationDecisionInput,
  invitationIdInput,
  invitationInput,
} from "@/lib/commands/applications.input";
import {
  accountClosureInput,
  emailContactIdInput,
  emailContactInput,
  nextOfKinInput,
  primaryEmailConfirmationInput,
} from "@/lib/commands/profile.input";
import { pageInput } from "@/lib/mcp/pagination";
import { defineToolMeta } from "@/lib/mcp/types";

// Tools for invitations, applications, the partner profile, email contacts,
// next of kin and account closure. Pure data: no server imports. Handlers are
// in onboarding-profile.ts.

// --- Administrators: invitations and applications ---------------------------

export const adminListApplications = defineToolMeta({
  name: "admin_list_applications",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List partner applications",
  description:
    "Lists applications as Admin → Applications shows them: view review (submitted, oldest first; the default) or history (approved, rejected, abandoned; newest first). Also returns total and pending_count. National ID numbers are never returned.",
  inputSchema: z.object({
    ...pageInput,
    view: z
      .enum(["review", "history"])
      .optional()
      .describe("review (default) or history."),
  }),
});

export const adminListInvitations = defineToolMeta({
  name: "admin_list_invitations",
  role: "admin",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "List application invitations",
  description:
    "Lists application invitations, newest first: id, invited email, created and expiry times, and status (active, used, revoked or expired). The invitation link itself is never returned.",
  inputSchema: z.object({ ...pageInput }),
});

export const adminCreateInvitation = defineToolMeta({
  name: "admin_create_invitation",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 1,
  title: "Invite someone to apply",
  description:
    "Emails a one-time application link, valid for seven days, to one address. The link is not returned. An address may hold several live invitations, so check admin_list_invitations first.",
  inputSchema: invitationInput,
});

export const adminRevokeInvitation = defineToolMeta({
  name: "admin_revoke_invitation",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Revoke an application invitation",
  description:
    "Revokes an unused invitation so its link stops working. A used invitation is left as it is. Take invitationId from admin_list_invitations.",
  inputSchema: invitationIdInput,
  destructive: true,
});

export const adminReissueInvitation = defineToolMeta({
  name: "admin_reissue_invitation",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 1,
  title: "Reissue an application invitation",
  description:
    "Revokes an unused invitation and emails a new seven-day link to the same address. If the email cannot be sent the replacement is revoked too, and no live link remains. Take invitationId from admin_list_invitations.",
  inputSchema: invitationIdInput,
});

export const adminApproveApplication = defineToolMeta({
  name: "admin_approve_application",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 1,
  title: "Approve a partner application",
  description:
    "Approves a submitted application after the offline identity check: creates the partner's sign-in and profile as KYC verified and requests their first sign-in email. verificationReference is required. Read admin_list_applications first.",
  inputSchema: applicationDecisionInput,
});

export const adminRejectApplication = defineToolMeta({
  name: "admin_reject_application",
  role: "admin",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Reject a partner application",
  description:
    "Rejects a submitted application and erases the applicant's encrypted national ID material at once. Cannot be undone, and the applicant is not emailed. verificationReference is required.",
  inputSchema: applicationDecisionInput,
  destructive: true,
});

// --- Partners: profile, next of kin, email contacts, closure -----------------

export const partnerGetProfile = defineToolMeta({
  name: "partner_get_profile",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Read my profile",
  description:
    "Returns the caller's own profile page: contact details, KYC status, email contacts with their ids and status, any pending primary email change, next of kin, and the standing reinvest authorization or the terms available to accept.",
  inputSchema: z.object({}),
});

export const partnerSaveNextOfKin = defineToolMeta({
  name: "partner_save_next_of_kin",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Save my next of kin",
  description:
    "Sets or replaces the caller's next of kin (their intended beneficiary and estate contact). State every field: this replaces the whole record. Read partner_get_profile for the current one.",
  inputSchema: nextOfKinInput,
  idempotent: true,
});

export const partnerAddEmailContact = defineToolMeta({
  name: "partner_add_email_contact",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 1,
  title: "Add an email contact",
  description:
    "Adds an additional email address to the caller's account (at most two) and emails it a one-hour verification link. The address stays inactive until its owner opens that link in a browser.",
  inputSchema: emailContactInput,
});

export const partnerResendEmailVerification = defineToolMeta({
  name: "partner_resend_email_verification",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 1,
  title: "Resend an email contact's verification",
  description:
    "Emails a new one-hour verification link to one of the caller's pending additional emails; the earlier link stops working. Take emailId from partner_get_profile.",
  inputSchema: emailContactIdInput,
});

export const partnerRemoveEmailContact = defineToolMeta({
  name: "partner_remove_email_contact",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Remove an email contact",
  description:
    "Removes one of the caller's additional email addresses, pending or verified. The primary email cannot be removed. Take emailId from partner_get_profile.",
  inputSchema: emailContactIdInput,
  destructive: true,
});

export const partnerPromoteEmailContact = defineToolMeta({
  name: "partner_promote_email_contact",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Make an email contact primary",
  description:
    "Makes one of the caller's verified additional emails the primary email at once: sign-in links and notifications go there, and the old primary stays as a contact. Partner accounts only. Take emailId from partner_get_profile.",
  inputSchema: emailContactIdInput,
});

export const partnerRequestPrimaryEmailChange = defineToolMeta({
  name: "partner_request_primary_email_change",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 1,
  title: "Start a primary email change",
  description:
    "Starts changing the caller's primary email to a new address: a confirmation link, valid 24 hours, is emailed there. Nothing changes until it is confirmed with partner_confirm_primary_email_change. Partner accounts only.",
  inputSchema: emailContactInput,
});

export const partnerGetPrimaryEmailChange = defineToolMeta({
  name: "partner_get_primary_email_change",
  role: "partner",
  kind: "read",
  critical: false,
  emailCount: 0,
  title: "Review a primary email change",
  description:
    "Shows what a primary email confirmation link would change, from its token: ready (with the current and new address), expired, complete, invalid, or belonging to another account. Changes nothing. Read this before confirming.",
  inputSchema: primaryEmailConfirmationInput,
});

export const partnerConfirmPrimaryEmailChange = defineToolMeta({
  name: "partner_confirm_primary_email_change",
  role: "partner",
  kind: "write",
  critical: true,
  emailCount: 0,
  title: "Confirm a primary email change",
  description:
    "Completes a primary email change with the token from the link emailed to the new address. Sign-in links and notifications move there and the old address leaves the account. Read partner_get_primary_email_change first. Partner accounts only.",
  inputSchema: primaryEmailConfirmationInput,
  destructive: true,
});

export const partnerRequestAccountClosure = defineToolMeta({
  name: "partner_request_account_closure",
  role: "partner",
  kind: "write",
  critical: false,
  emailCount: 0,
  title: "Request closure of my account",
  description:
    "Disables the caller's own portal access at once and asks staff to close the account. Only staff can restore access, and every connected agent, this one included, loses access. Records that must be retained stay on file.",
  inputSchema: accountClosureInput,
  destructive: true,
});

export const onboardingProfileToolMeta = [
  adminListApplications,
  adminListInvitations,
  adminCreateInvitation,
  adminRevokeInvitation,
  adminReissueInvitation,
  adminApproveApplication,
  adminRejectApplication,
  partnerGetProfile,
  partnerSaveNextOfKin,
  partnerAddEmailContact,
  partnerResendEmailVerification,
  partnerRemoveEmailContact,
  partnerPromoteEmailContact,
  partnerRequestPrimaryEmailChange,
  partnerGetPrimaryEmailChange,
  partnerConfirmPrimaryEmailChange,
  partnerRequestAccountClosure,
];
