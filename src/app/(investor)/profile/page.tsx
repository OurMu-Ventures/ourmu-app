import type { Metadata } from "next";
import Link from "next/link";

import { ConnectedAgents } from "@/components/AgentAccess";
import { AccountEmailsPanel, NextOfKinForm } from "@/components/forms";
import {
  StandingTermsAcceptForm,
  StandingTermsRevokeForm,
} from "@/components/maturity-forms";
import { requireInvestor } from "@/lib/auth";
import { getMcpEnv } from "@/lib/env";
import { dateTime, enumLabel } from "@/lib/format";
import { listGrants } from "@/lib/mcp/store";
import type { McpGrantListItem } from "@/lib/mcp/types";
import {
  getNextOfKin,
  getPendingPrimaryEmailChange,
  getStandingAuthorization,
  listAccountEmails,
  listStandingAgreements,
} from "@/lib/queries/profile";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Profile" };

export default async function ProfilePage() {
  const profile = await requireInvestor();
  const supabase = await createClient();
  const kin = await getNextOfKin(supabase, profile.id);
  const accountEmails = await listAccountEmails(supabase, profile.id);
  // Change requests hold token hashes and are invisible to the user-scoped
  // client, so read the caller's own pending request with the admin client.
  const pendingChange = await getPendingPrimaryEmailChange(
    createAdminClient(),
    profile.id,
  );
  const [standingAuth, standingAgreements] = await Promise.all([
    getStandingAuthorization(supabase, profile.id),
    listStandingAgreements(supabase),
  ]);
  // Connected AI apps. The section exists only where agent access is deployed.
  let agentGrants: McpGrantListItem[] | null = null;
  let agentGrantsUnavailable = false;
  if (getMcpEnv().enabled) {
    try {
      agentGrants = await listGrants({ userId: profile.id });
    } catch {
      agentGrantsUnavailable = true;
    }
  }
  const standingVersion = Array.isArray(standingAuth?.agreement_versions)
    ? standingAuth.agreement_versions[0]
    : standingAuth?.agreement_versions;
  return (
    <>
      <p className="eyebrow">Profile and contract contact</p>
      <h1 className="page-title">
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
          emails={accountEmails}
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
            <StandingTermsAcceptForm agreements={standingAgreements} />
          )}
        </div>
      </section>
      {(agentGrants || agentGrantsUnavailable) && (
        <section style={{ marginTop: "2rem" }}>
          <h2>Connected agents</h2>
          <p className="muted">
            AI apps you have allowed to act for you in the portal. A connected
            app can do everything you can do here. Disconnect one to stop it
            at once.
          </p>
          <div className="card">
            {agentGrants ? (
              <ConnectedAgents grants={agentGrants} />
            ) : (
              <p className="notice" role="alert">
                Connected agents are unavailable right now.
              </p>
            )}
          </div>
        </section>
      )}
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
