import "server-only";

import { createHash } from "node:crypto";

import { createClient as createSupabaseClient } from "@supabase/supabase-js";

import { invitationStatus } from "@/lib/application-views";
import {
  approveApplication,
  createInvitation,
  reissueInvitation,
  rejectApplication,
  revokeInvitation,
} from "@/lib/commands/applications";
import type { InvestorCtx } from "@/lib/commands/context";
import {
  addAccountEmail,
  confirmPrimaryEmailChange,
  partnerAccountsOnly,
  promoteAdditionalEmail,
  removeAccountEmail,
  requestAccountClosure,
  requestPrimaryEmailChange,
  resendAccountEmailVerification,
  saveNextOfKin,
} from "@/lib/commands/profile";
import { fail, ok } from "@/lib/commands/result";
import { getPublicEnv } from "@/lib/env";
import {
  cursorOffset,
  invalidCursor,
  offsetPage,
  pageLimit,
  type PageInput,
} from "@/lib/mcp/pagination";
import { defineTool } from "@/lib/mcp/tool";
import {
  applicationListQuery,
  pendingApplicationsCount,
} from "@/lib/queries/applications";
import {
  getNextOfKin,
  getPendingPrimaryEmailChange,
  getPrimaryEmailConfirmation,
  getStandingAuthorization,
  listAccountEmails,
  listStandingAgreements,
} from "@/lib/queries/profile";

import * as meta from "@/lib/mcp/tools/onboarding-profile.meta";

// --- Administrators: invitations and applications ---------------------------

/**
 * One page of a tab of Admin → Applications, read with the page's own query.
 * PostgREST answers an offset past the last row with PGRST103 and no rows;
 * for an agent that is simply an empty last page.
 */
async function applicationsPage(
  ctx: InvestorCtx,
  tab: "review" | "history" | "invitations",
  input: PageInput,
) {
  const offset = cursorOffset(input.cursor);
  if (offset === null) return invalidCursor();
  const limit = pageLimit(input);
  const db = ctx.db;
  const [pending, list] = await Promise.all([
    pendingApplicationsCount(db),
    applicationListQuery(db, tab, offset, offset + limit),
  ]);
  const pastTheEnd = list.error?.code === "PGRST103";
  if (list.error && !pastTheEnd)
    return fail(
      "applications_unavailable",
      "Applications could not be loaded. Try again shortly.",
      { retryable: true },
    );
  return ok("Page.", {
    rows: pastTheEnd ? [] : (list.data ?? []),
    limit,
    offset,
    total: pastTheEnd ? null : (list.count ?? 0),
    pendingCount: pending.error ? null : (pending.count ?? 0),
  });
}

/**
 * A client with no session, for asking Supabase Auth to email a sign-in
 * link. It makes the same request as the portal's session client (the same
 * flow type), so the link in the email is the one the portal's sign-in page
 * expects. Nothing is stored.
 */
async function signInLinkClient() {
  const env = getPublicEnv();
  return createSupabaseClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
    {
      auth: {
        flowType: "pkce",
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    },
  );
}

// --- Partners: email contacts -----------------------------------------------

type Contact = Awaited<ReturnType<typeof listAccountEmails>>[number];
type PendingChange = Awaited<ReturnType<typeof getPendingPrimaryEmailChange>>;

function contactStatus(contact: Contact) {
  return contact.is_primary
    ? "primary"
    : contact.verified_at
      ? "verified"
      : "pending";
}

function describeContacts(contacts: Contact[]) {
  return contacts.length
    ? contacts
        .map((contact) => `- ${contact.email} (${contactStatus(contact)})`)
        .join("\n")
    : "- none";
}

/**
 * Names the state a confirmation summary was built from. If the contacts or
 * the pending change differ when the code comes back, the code is refused.
 * Holds no secret: ids, addresses and dates the account holder already sees.
 */
function revisionOf(state: unknown) {
  return createHash("sha256").update(JSON.stringify(state)).digest("hex");
}

/** The caller's own contacts and pending change, as the profile page reads them. */
async function emailState(ctx: InvestorCtx) {
  const db = ctx.db;
  const contacts = await listAccountEmails(db, ctx.userId);
  const pending = await getPendingPrimaryEmailChange(db, ctx.userId);
  return { contacts, pending, revision: revisionOf({ contacts, pending }) };
}

function pendingChangeRefusal(pending: NonNullable<PendingChange>) {
  return fail(
    "change_already_pending",
    `A change to ${pending.new_email} is already pending. Use the link already sent to that address, or wait for it to expire before starting another.`,
  );
}

const READ_PROFILE_FIRST =
  "Read partner_get_profile for the caller's email contacts and their ids.";

export const onboardingProfileTools = [
  defineTool(meta.adminListApplications, {
    handler: async (ctx, input) => {
      const page = await applicationsPage(ctx, input.view ?? "review", input);
      if (!page.ok) return page;
      const { rows, limit, offset, total, pendingCount } = page.data;
      // Only what the page's cards show; never review references, notes or
      // anything of the national ID.
      const applications = rows.flatMap((item) =>
        "legal_name" in item ? [item] : [],
      );
      const listed = offsetPage(applications, limit, offset);
      return ok(
        listed.items.length === 1
          ? "1 application."
          : `${listed.items.length} applications.`,
        { ...listed, total, pending_count: pendingCount },
      );
    },
  }),

  defineTool(meta.adminListInvitations, {
    handler: async (ctx, input) => {
      const page = await applicationsPage(ctx, "invitations", input);
      if (!page.ok) return page;
      const { rows, limit, offset, total } = page.data;
      const now = Date.now();
      const invitations = rows.flatMap((item) =>
        "invited_email" in item
          ? [{ ...item, status: invitationStatus(item, now) }]
          : [],
      );
      const listed = offsetPage(invitations, limit, offset);
      return ok(
        listed.items.length === 1
          ? "1 invitation."
          : `${listed.items.length} invitations.`,
        { ...listed, total },
      );
    },
  }),

  defineTool(meta.adminCreateInvitation, {
    handler: (ctx, input) => createInvitation(ctx, input),
  }),

  defineTool(meta.adminRevokeInvitation, {
    handler: (ctx, input) => revokeInvitation(ctx, input),
  }),

  defineTool(meta.adminReissueInvitation, {
    handler: (ctx, input) => reissueInvitation(ctx, input),
  }),

  defineTool(meta.adminApproveApplication, {
    // No cookie session here: the first sign-in email is requested through a
    // client with no session.
    handler: (ctx, input) =>
      approveApplication(ctx, input, { signInLinkClient }),
  }),

  defineTool(meta.adminRejectApplication, {
    handler: (ctx, input) => rejectApplication(ctx, input),
  }),

  defineTool(meta.partnerGetProfile, {
    handler: async (ctx) => {
      // Service-role reads: the owner filter inside each query is the only line.
      const db = ctx.db;
      const { profile } = ctx;
      const nextOfKin = await getNextOfKin(db, ctx.userId);
      const contacts = await listAccountEmails(db, ctx.userId);
      const pending = await getPendingPrimaryEmailChange(db, ctx.userId);
      const standing = await getStandingAuthorization(db, ctx.userId);
      const active = standing && !standing.revoked_at ? standing : null;
      const version = Array.isArray(active?.agreement_versions)
        ? active.agreement_versions[0]
        : active?.agreement_versions;
      return ok("The caller's profile.", {
        legal_name: profile.legal_name,
        email: profile.email,
        phone: profile.phone,
        address: profile.address,
        district: profile.district,
        country: profile.country,
        kyc_status: profile.kyc_status,
        email_contacts: contacts.map((contact) => ({
          id: contact.id,
          email: contact.email,
          status: contactStatus(contact),
        })),
        pending_primary_email_change:
          pending &&
          (pending.mode === "new_address" || pending.mode === "promote_alias")
            ? {
                new_email: pending.new_email,
                mode: pending.mode,
                expires_at: pending.expires_at,
              }
            : null,
        next_of_kin: nextOfKin,
        standing_reinvest_authorization: active
          ? {
              authorized_at: active.authorized_at,
              agreement_version: version?.version ?? null,
              agreement_title: version?.title ?? null,
            }
          : null,
        // As on the page: the terms to choose from are offered only while no
        // authorization is live.
        standing_terms_available: active
          ? []
          : await listStandingAgreements(db),
      });
    },
  }),

  defineTool(meta.partnerSaveNextOfKin, {
    handler: (ctx, input) => saveNextOfKin(ctx, input),
  }),

  // The six tools below change where sign-in links go. Each needs the emailed
  // code; its summary states the change with the real addresses, and its
  // revision is the caller's contacts and pending change at that moment.

  defineTool(meta.partnerAddEmailContact, {
    preview: async (ctx, input) => {
      const { contacts, revision } = await emailState(ctx);
      // What the command would refuse anyway is refused here, before a code
      // is emailed: codes are few (three a day for an account).
      if (contacts.some((item) => item.email === input.email))
        return fail(
          "email_not_added",
          `That email address cannot be added: it is already on this account. ${READ_PROFILE_FIRST}`,
        );
      if (contacts.filter((item) => !item.is_primary).length >= 2)
        return fail(
          "too_many_email_contacts",
          "You can add at most two additional email addresses.",
        );
      return ok("Preview.", {
        summary: `Add ${input.email} as an additional email contact on ${ctx.profile.legal_name}'s account. A verification link is emailed to ${input.email}. Once that link is opened, the address receives account notifications and can request sign-in links.\n\nEmail contacts now:\n${describeContacts(contacts)}`,
        revision,
      });
    },
    handler: (ctx, input) => addAccountEmail(ctx, input),
  }),

  defineTool(meta.partnerResendEmailVerification, {
    preview: async (ctx, input) => {
      const { contacts, revision } = await emailState(ctx);
      const contact = contacts.find((item) => item.id === input.emailId);
      if (!contact || contactStatus(contact) !== "pending")
        return fail(
          "email_not_pending",
          `Only pending additional emails can be resent. ${READ_PROFILE_FIRST}`,
        );
      return ok("Preview.", {
        summary: `Email a new one-hour verification link to ${contact.email}, a pending email contact on ${ctx.profile.legal_name}'s account. The link sent earlier stops working. Once the new link is opened, the address receives account notifications and can request sign-in links.`,
        revision,
      });
    },
    handler: (ctx, input) => resendAccountEmailVerification(ctx, input),
  }),

  defineTool(meta.partnerRemoveEmailContact, {
    preview: async (ctx, input) => {
      const { contacts, revision } = await emailState(ctx);
      const contact = contacts.find((item) => item.id === input.emailId);
      if (!contact || contact.is_primary)
        return fail(
          "primary_email_not_removable",
          `The primary email cannot be removed. ${READ_PROFILE_FIRST}`,
        );
      return ok("Preview.", {
        summary: `Remove ${contact.email} (${contactStatus(contact)}) from the email contacts of ${ctx.profile.legal_name}'s account. It will no longer receive account notifications and can no longer request sign-in links.\n\nEmail contacts now:\n${describeContacts(contacts)}`,
        revision,
      });
    },
    handler: (ctx, input) => removeAccountEmail(ctx, input),
  }),

  defineTool(meta.partnerPromoteEmailContact, {
    preview: async (ctx, input) => {
      const refused = partnerAccountsOnly(ctx);
      if (refused) return refused;
      const { contacts, pending, revision } = await emailState(ctx);
      const contact = contacts.find((item) => item.id === input.emailId);
      if (!contact || contactStatus(contact) !== "verified")
        return fail(
          "email_not_verified_contact",
          `Only verified additional emails can be made primary. ${READ_PROFILE_FIRST}`,
        );
      if (pending) return pendingChangeRefusal(pending);
      const primary =
        contacts.find((item) => item.is_primary)?.email ?? ctx.profile.email;
      return ok("Preview.", {
        summary: `Make ${contact.email} the primary email of ${ctx.profile.legal_name}'s account in place of ${primary}. This takes effect at once: sign-in links and notifications go to ${contact.email}, and ${primary} stays on the account as a verified contact.`,
        revision,
      });
    },
    handler: (ctx, input) => promoteAdditionalEmail(ctx, input),
  }),

  defineTool(meta.partnerRequestPrimaryEmailChange, {
    preview: async (ctx, input) => {
      const refused = partnerAccountsOnly(ctx);
      if (refused) return refused;
      const { contacts, pending, revision } = await emailState(ctx);
      // The command's own refusals that these reads already decide, made
      // before a code is emailed.
      if (contacts.some((item) => item.is_primary && item.email === input.email))
        return fail(
          "already_primary",
          "That address is already your primary email.",
        );
      if (contacts.some((item) => !item.is_primary && item.email === input.email))
        return fail(
          "already_a_contact",
          "That address is already one of your contacts. Use partner_promote_email_contact to make it primary.",
        );
      // An expired request is cleared by the command; a live one for another
      // address blocks a new one. For the same address the link is sent again.
      const live =
        pending &&
        !(
          pending.expires_at &&
          new Date(pending.expires_at).getTime() <= Date.now()
        )
          ? pending
          : null;
      if (live && live.new_email !== input.email)
        return pendingChangeRefusal(live);
      const primary =
        contacts.find((item) => item.is_primary)?.email ?? ctx.profile.email;
      return ok("Preview.", {
        summary: `Start changing the primary email of ${ctx.profile.legal_name}'s account from ${primary} to ${input.email}. A confirmation link, valid for 24 hours, is emailed to ${input.email}. Nothing changes until that link is confirmed.${live ? "\n\nThis change was already requested: a new confirmation link is sent and the earlier one stops working." : ""}`,
        revision,
      });
    },
    handler: (ctx, input) => requestPrimaryEmailChange(ctx, input),
  }),

  defineTool(meta.partnerGetPrimaryEmailChange, {
    handler: async (ctx, input) => {
      // A link that belongs to another account answers "foreign" and nothing
      // about that account. The token is never returned.
      const status = await getPrimaryEmailConfirmation(
        ctx.db,
        ctx.userId,
        ctx.profile.email,
        input.token,
      );
      switch (status.kind) {
        case "ready":
          return ok(
            "This link is ready to confirm. Nothing has changed yet.",
            {
              status: "ready",
              current_email: status.currentEmail,
              new_email: status.newEmail,
            },
          );
        case "expired":
          return ok(
            "This confirmation link has expired. Request the change again for a new link.",
            { status: "expired", expires_at: status.expiresAt },
          );
        case "complete":
          return ok("This change is already complete.", { status: "complete" });
        case "foreign":
          return ok(
            "This confirmation link belongs to a different account.",
            { status: "foreign" },
          );
        default:
          return ok(
            "This confirmation link is invalid or has already been used.",
            { status: "invalid" },
          );
      }
    },
  }),

  defineTool(meta.partnerConfirmPrimaryEmailChange, {
    preview: async (ctx, input) => {
      const refused = partnerAccountsOnly(ctx);
      if (refused) return refused;
      const status = await getPrimaryEmailConfirmation(
        ctx.db,
        ctx.userId,
        ctx.profile.email,
        input.token,
      );
      if (status.kind === "foreign")
        return fail(
          "confirmation_link_other_account",
          "This confirmation link belongs to a different account. Sign in with the requesting account to continue.",
        );
      if (status.kind === "complete")
        return fail(
          "change_already_complete",
          "This change is already complete. Sign in with your primary email.",
        );
      if (status.kind === "expired")
        return fail(
          "confirmation_link_expired",
          "This confirmation link has expired. Request the change again for a new link.",
        );
      if (status.kind !== "ready")
        return fail(
          "confirmation_link_invalid",
          "This confirmation link is invalid or has already been used.",
        );
      return ok("Preview.", {
        summary: `Change the primary email of ${ctx.profile.legal_name}'s account from ${status.currentEmail} to ${status.newEmail}. This takes effect at once: sign-in links and notifications go to ${status.newEmail}, and ${status.currentEmail} is removed from the account.`,
        // The addresses, never the token.
        revision: revisionOf({
          from: status.currentEmail,
          to: status.newEmail,
        }),
      });
    },
    handler: (ctx, input) => confirmPrimaryEmailChange(ctx, input),
  }),

  defineTool(meta.partnerRequestAccountClosure, {
    // The command answers with the sign-out effect; the wrapper turns it into
    // ending every agent's access to this account.
    handler: (ctx, input) => requestAccountClosure(ctx, input),
  }),
];
