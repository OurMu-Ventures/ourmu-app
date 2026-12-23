import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { AgentConsentForms } from "@/components/AgentConsent";
import { getMcpEnv } from "@/lib/env";
import {
  loadConsentState,
  saveAuthorizationApproval,
} from "@/lib/mcp/authorization";
import {
  consentPath,
  parseAuthorizationId,
  type ConsentRequest,
} from "@/lib/mcp/consent";

export const metadata: Metadata = {
  title: "Connect an AI app",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

function Notice({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <main id="main" className="narrow">
      <p className="eyebrow">Agent access</p>
      <h1 className="page-title">{title}</h1>
      <p className="notice">{children}</p>
    </main>
  );
}

function StartAgain() {
  return (
    <Notice title="Start the connection again">
      This connection request has expired or was already used. Start the
      connection again from your AI app.
    </Notice>
  );
}

// The consent screen: a signed-in person lets an AI app act for them. Opening
// it changes nothing in the portal; only the Approve button records a grant.
export default async function ConsentPage({
  params,
}: {
  params: Promise<{ authorizationId: string }>;
}) {
  if (!getMcpEnv().enabled) notFound();
  const authorizationId = parseAuthorizationId((await params).authorizationId);
  if (!authorizationId) return <StartAgain />;

  // Every check below happens before Supabase Auth is asked about the
  // request: when it remembers an earlier consent, asking is approving.
  const { decision, profile, supabase } =
    await loadConsentState(authorizationId);
  const back = encodeURIComponent(consentPath(authorizationId));
  switch (decision.kind) {
    case "not_found":
      notFound();
    case "sign_in":
      redirect(`/login?next=${back}`);
    case "no_access":
      redirect("/login?disabled=1");
    case "two_factor":
      redirect(`/admin/mfa?next=${back}`);
    case "expired":
      return <StartAgain />;
    case "switched_off":
      return (
        <Notice title="Agent access is switched off">
          AI apps cannot be connected to the portal at the moment. Nothing was
          approved.
        </Notice>
      );
    case "unavailable":
      return (
        <Notice title="This request could not be checked">
          Nothing was approved. Try the connection again from your AI app in a
          few minutes.
        </Notice>
      );
    case "other_account":
      return (
        <Notice title="Different account">
          This connection request was started with a different account. Sign in
          with that account, or start the connection again from your AI app.
        </Notice>
      );
  }

  let request: ConsentRequest = decision;
  let unrecognised = decision.kind === "ask" && decision.unrecognised;
  if (decision.kind === "continue") {
    // The portal's own grant is live (and, for an administrator, recent
    // enough), so Supabase may carry on without another question.
    const details =
      await supabase?.auth.oauth.getAuthorizationDetails(authorizationId);
    if (!details || details.error || !details.data) return <StartAgain />;
    if ("redirect_url" in details.data) {
      if (!profile) return <StartAgain />;
      const recorded = await saveAuthorizationApproval(
        authorizationId,
        profile.id,
        decision,
        false,
      ).catch(() => false);
      if (!recorded) return <StartAgain />;
      redirect(details.data.redirect_url);
    }
    // Supabase wants a fresh answer after all: ask.
    request = decision;
    unrecognised = !decision.target.trusted;
  }

  const { authorization, target, isAdmin } = request;
  const blocked = decision.kind === "blocked";
  const appName = authorization.clientName?.trim() || "Unnamed app";
  return (
    <main id="main" className="narrow">
      <p className="eyebrow">Agent access</p>
      <h1 className="page-title">Connect an AI app to your account</h1>
      <p>
        An app at <strong>{target.label}</strong> is asking to act for you on
        the OURMU partner portal.
      </p>
      <div className="card">
        <p>
          <strong>Where you will be sent after approving</strong>
          <br />
          <span style={{ overflowWrap: "anywhere" }}>
            {authorization.redirectUri}
          </span>
        </p>
        <p>
          <strong>What the app calls itself</strong>
          <br />
          {appName}
          <br />
          <small className="muted">
            The app chose this name itself. We cannot verify it, so go by the
            address above.
          </small>
        </p>
        <p>
          <strong>Your account</strong>
          <br />
          {profile?.legal_name} · {profile?.email}
        </p>
      </div>
      {blocked ? (
        <p className="error" role="alert">
          Administrators can only connect apps from the approved list, and{" "}
          {target.label} is not on it. Nothing was approved. If this app should
          be allowed, add its host to the approved list in the portal&apos;s
          configuration first.
        </p>
      ) : (
        <>
          {unrecognised && (
            <p className="error" role="alert">
              <strong>We do not recognise this app.</strong> Approve only if you
              started this connection yourself, just now, from an AI app you
              trust. If someone sent you this link, choose Deny.
            </p>
          )}
          <p>
            If you approve, the app can do{" "}
            <strong>everything you can do</strong> in the portal on your behalf:
            read your information and documents, and make changes
            {isAdmin ? ", including every administrator action" : ""}. What it
            reads is shared with the AI service behind the app.
          </p>
          <p className="muted">
            A few actions still need a code that we email to you each time, such
            as signing an agreement or changing email contacts. You can
            disconnect the app at any time under{" "}
            <Link href="/profile">Profile → Connected agents</Link>.
          </p>
        </>
      )}
      <div className="card">
        <AgentConsentForms
          authorizationId={authorizationId}
          canApprove={!blocked}
          needsCode={isAdmin}
        />
      </div>
    </main>
  );
}
