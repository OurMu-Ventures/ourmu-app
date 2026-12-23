import type { Metadata } from "next";
import Link from "next/link";

import { ConfirmPrimaryEmailForm } from "@/components/forms";
import { requireInvestor } from "@/lib/auth";
import { dateTime } from "@/lib/format";
import { getPrimaryEmailConfirmation } from "@/lib/queries/profile";
import { createAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Primary email change" };

// Deliberate-confirmation page for primary-email changes.
export default async function ConfirmPrimaryEmailPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[] }>;
}) {
  const profile = await requireInvestor();
  const params = await searchParams;
  // Read-only lookup: only the Confirm button (a POST with a fresh sign-in)
  // finalizes, via the guarded database trigger behind the Auth admin API.
  const status = await getPrimaryEmailConfirmation(
    createAdminClient(),
    profile.id,
    profile.email,
    params.token,
  );

  if (status.kind === "foreign") {
    return (
      <>
        <p className="eyebrow">Primary email change</p>
        <h1 className="page-title">
          Different account
        </h1>
        <p className="notice">
          This confirmation link belongs to a different account. Sign in with
          the requesting account, then open the link again.
        </p>
      </>
    );
  }
  if (status.kind === "complete") {
    return (
      <>
        <p className="eyebrow">Primary email change</p>
        <h1 className="page-title">Already complete</h1>
        <p className="notice">
          This change is already complete. Sign in with your primary email.
        </p>
      </>
    );
  }
  if (status.kind === "expired") {
    return (
      <>
        <p className="eyebrow">Primary email change</p>
        <h1 className="page-title">Link expired</h1>
        <p className="notice">
          This confirmation link expired on {dateTime(status.expiresAt)}.
          Request the change again from{" "}
          <Link href="/profile">Profile → Email contacts</Link> for a new link.
        </p>
      </>
    );
  }
  if (status.kind === "ready") {
    return (
      <>
        <p className="eyebrow">Primary email change</p>
        <h1 className="page-title">Confirm new email</h1>
        <p className="muted">
          Opening this link changed nothing. The change completes only when you
          choose Confirm below while signed in with a fresh sign-in (issued
          within the last 10 minutes).
        </p>
        <div className="card">
          <ConfirmPrimaryEmailForm
            token={status.token}
            newEmail={status.newEmail}
            currentEmail={status.currentEmail}
          />
        </div>
      </>
    );
  }
  return (
    <>
      <p className="eyebrow">Primary email change</p>
      <h1 className="page-title">
        Confirmation link invalid
      </h1>
      <p className="notice">
        This confirmation link is invalid or has already been used. Request
        the change again from <Link href="/profile">Profile → Email contacts</Link> for
        a new link.
      </p>
    </>
  );
}
