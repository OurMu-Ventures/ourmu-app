import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";

import { getMcpEnv } from "@/lib/env";
import { consentPath, parseAuthorizationId } from "@/lib/mcp/consent";

export const metadata: Metadata = {
  title: "Connect an AI app",
  robots: { index: false, follow: false },
};

export const dynamic = "force-dynamic";

// Supabase Auth sends the browser here with ?authorization_id=…. This page
// only moves the id into the path: a path without a query string survives the
// sign-in and two-factor round trips, and the consent screen itself lives at
// /oauth/consent/<authorization id>.
export default async function ConsentEntryPage({
  searchParams,
}: {
  searchParams: Promise<{ authorization_id?: string | string[] }>;
}) {
  if (!getMcpEnv().enabled) notFound();
  const params = await searchParams;
  const authorizationId = parseAuthorizationId(params.authorization_id);
  if (authorizationId) redirect(consentPath(authorizationId));
  return (
    <main id="main" className="narrow">
      <p className="eyebrow">Agent access</p>
      <h1 className="page-title">Start the connection again</h1>
      <p className="notice">
        This connection link is incomplete. Start the connection again from your
        AI app.
      </p>
    </main>
  );
}
