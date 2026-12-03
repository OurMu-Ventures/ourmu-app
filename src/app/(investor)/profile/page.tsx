import type { Metadata } from "next";
import Link from "next/link";

import { AccountEmailsPanel, NextOfKinForm } from "@/components/forms";
import {
  StandingTermsAcceptForm,
  StandingTermsRevokeForm,
} from "@/components/maturity-forms";
import { requireInvestor } from "@/lib/auth";
import { dateTime, enumLabel } from "@/lib/format";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Profile" };

export default async function ProfilePage() {
  const profile = await requireInvestor();
  const supabase = await createClient();
  const { data: kin } = await supabase
    .from("next_of_kin")
    .select("*")
    .eq("user_id", profile.id)
    .maybeSingle();
  const { data: accountEmails } = await supabase
    .from("account_emails")
    .select("id,email,is_primary,verified_at")
    .eq("user_id", profile.id)
    .order("is_primary", { ascending: false })
    .order("created_at");
  // Change requests hold token hashes and are invisible to the user-scoped
  // client, so read the caller's own pending request with the admin client.
  const { data: pendingChange } = await createAdminClient()
    .from("primary_email_change_requests")
    .select("new_email,mode,expires_at")
    .eq("user_id", profile.id)
    .is("finalized_at", null)
    .order("requested_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  const [{ data: standingAuth }, { data: standingAgreements }] =
    await Promise.all([
      supabase
        .from("maturity_reinvest_authorizations")
        .select("id,authorized_at,revoked_at,agreement_versions(version,title)")
        .eq("investor_id", profile.id)
        .eq("scope", "all_portal")
        .maybeSingle(),
      supabase
        .from("agreement_versions")
        .select("id,version,title")
        .eq("is_legally_approved", true)
        .not("published_at", "is", null)
        .order("published_at", { ascending: false }),
    ]);
  const standingVersion = Array.isArray(standingAuth?.agreement_versions)
    ? standingAuth.agreement_versions[0]
    : standingAuth?.agreement_versions;
  return (
    <>
      <p className="eyebrow">Profile and contract contact</p>
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>
        {profile.legal_name}
      </h1>
      <div className="grid">
        <article className="card">
          <h2>Contact</h2>
          <p>
            {profile.email}
            <br />
            {profile.phone}
            <br />
            {profile.address}, {profile.district}, {profile.country}
          </p>
        </article>
        <article className="card">
          <h2>KYC</h2>
          <p>
            <span className="badge">{enumLabel(profile.kyc_status)}</span>
          </p>
          <p className="muted">Verification is performed offline.</p>
        </article>
      </div>
      <section style={{ marginTop: "2rem" }}>
        <h2>Email contacts</h2>
        <p className="muted">Verified contacts receive account notifications and can request a secure sign-in link. Promote a verified contact or confirm a new address to change your primary email.</p>
        <div className="card"><AccountEmailsPanel
          emails={accountEmails ?? []}
          pendingChange={
            pendingChange &&
            (pendingChange.mode === "new_address" ||
              pendingChange.mode === "promote_alias")
              ? {
                  newEmail: pendingChange.new_email,
                  mode: pendingChange.mode,
                  expiresAt: pendingChange.expires_at,
                }
              : null
          }
        /></div>
      </section>
      <section style={{ marginTop: "2rem" }}>
        <h2>Beneficiary and estate contact</h2>
        <p className="muted">
          This person is your intended beneficiary and estate contact. Any
          release remains subject to applicable succession law and proof of
          authority.
        </p>
        <div className="card">
          <NextOfKinForm current={kin ?? undefined} />
        </div>
      </section>
      <section style={{ marginTop: "2rem" }}>
        <h2>Standing reinvest authorization</h2>
        <p className="muted">
          Authorize automatic full reinvestment of unanswered maturities
          under one approved terms version. A rollover completes only while
          this authorization is live and the destination cycle runs on these
          exact terms; anything else needs your explicit choice.
        </p>
        <div className="card">
          {standingAuth && !standingAuth.revoked_at ? (
            <>
              <p>
                Active since{" "}
                <strong>{dateTime(standingAuth.authorized_at)}</strong> under{" "}
                <strong>
                  {standingVersion?.version} · {standingVersion?.title}
                </strong>
                .
              </p>
              <StandingTermsRevokeForm />
            </>
          ) : (
            <StandingTermsAcceptForm agreements={standingAgreements ?? []} />
          )}
        </div>
      </section>
      <section style={{ marginTop: "2rem" }}>
        <h2>Close account</h2>
        <p className="muted">
          Request to close your portal account and remove access. Investment
          records that must be retained will remain on file.
        </p>
        <Button asChild variant="secondary">
          <Link href="/account/closure">Close account</Link>
        </Button>
      </section>
    </>
  );
}
