"use server";

import { redirect } from "next/navigation";

import { requestId } from "@/lib/db";
import { loadConsentState } from "@/lib/mcp/authorization";
import {
  denialRedirect,
  parseAuthorizationId,
  type ConsentDecision,
} from "@/lib/mcp/consent";
import { McpStoreError, upsertGrant } from "@/lib/mcp/store";
import type { ActionState } from "@/lib/validation";

// Approve and Deny on the consent screen. Nothing from the form is trusted
// except the authorization id, and that only as a key: the app, the redirect
// address and every check are read again on the server.

const START_AGAIN =
  "This connection request has expired or was already used. Start the connection again from your AI app.";

function refusal(decision: ConsentDecision): string {
  switch (decision.kind) {
    case "sign_in":
      return "Your sign-in has ended. Reload this page and sign in again.";
    case "no_access":
      return "This account does not currently have portal access.";
    case "two_factor":
      return "Verify two-factor authentication first. Reload this page to continue.";
    case "switched_off":
    case "not_found":
      return "Agent access is switched off.";
    case "other_account":
      return "This connection request belongs to a different account.";
    case "unavailable":
      return "The connection request could not be checked. Try again shortly.";
    case "blocked":
      return "Administrators can only connect apps from the approved list.";
    default:
      return START_AGAIN;
  }
}

/** Only stable provider codes are logged, never the code or a token. */
function logCode(event: string, error: unknown) {
  const code =
    typeof error === "object" && error !== null
      ? ((error as { code?: unknown }).code ??
        (error as { status?: unknown }).status)
      : undefined;
  console.error(event, { code: code ?? "unknown" });
}

export async function approveAgentAccess(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const authorizationId = parseAuthorizationId(formData.get("authorizationId"));
  if (!authorizationId) return { ok: false, message: START_AGAIN };

  const { decision, profile, supabase } =
    await loadConsentState(authorizationId);
  if (
    (decision.kind !== "ask" && decision.kind !== "continue") ||
    !profile ||
    !supabase
  ) {
    return { ok: false, message: refusal(decision) };
  }
  const { authorization, target, isAdmin } = decision;

  // An administrator proves two-factor now, in this request: a session that
  // passed it weeks ago does not count. The grant's two-factor time is taken
  // from this check.
  if (isAdmin) {
    const code = String(formData.get("code") ?? "").replace(/\s/g, "");
    if (!/^[0-9]{6}$/.test(code)) {
      return {
        ok: false,
        message: "Enter the six-digit code from your authenticator app.",
        fieldErrors: { code: ["Enter the six-digit code."] },
      };
    }
    const { data: factors, error: factorError } =
      await supabase.auth.mfa.listFactors();
    const factor = (factors?.totp ?? []).find(
      (item) => item.status === "verified",
    );
    if (factorError || !factor) {
      if (factorError) logCode("mcp.consent.factors_failed", factorError);
      return {
        ok: false,
        message:
          "No authenticator app is set up for this account. Set one up under administrator security, then start the connection again.",
      };
    }
    const challenge = await supabase.auth.mfa.challenge({
      factorId: factor.id,
    });
    if (challenge.error || !challenge.data) {
      logCode("mcp.consent.challenge_failed", challenge.error);
      return {
        ok: false,
        message: "The code could not be checked. Try again.",
      };
    }
    const verified = await supabase.auth.mfa.verify({
      factorId: factor.id,
      challengeId: challenge.data.id,
      code,
    });
    if (verified.error) {
      logCode("mcp.consent.verify_rejected", verified.error);
      return {
        ok: false,
        message: "That code was not accepted. Check the code and try again.",
        fieldErrors: { code: ["That code was not accepted."] },
      };
    }
  }

  // Ask Supabase Auth to issue the code. When it remembers the person's
  // consent, reading the details already does; otherwise approve explicitly.
  const details =
    await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
  if (details.error || !details.data) {
    logCode("mcp.consent.details_failed", details.error);
    return { ok: false, message: START_AGAIN };
  }
  let destination: string;
  if ("redirect_url" in details.data) {
    destination = details.data.redirect_url;
  } else {
    if (details.data.client.id !== authorization.clientId) {
      return { ok: false, message: START_AGAIN };
    }
    const approved = await supabase.auth.oauth.approveAuthorization(
      authorizationId,
      { skipBrowserRedirect: true },
    );
    if (approved.error || !approved.data?.redirect_url) {
      logCode("mcp.consent.approve_failed", approved.error);
      return { ok: false, message: START_AGAIN };
    }
    destination = approved.data.redirect_url;
  }

  // Record the portal's own grant only now that Supabase has approved. If
  // this fails the person is not sent back: a token without a grant is
  // refused by the MCP endpoint, so nothing was handed out.
  try {
    await upsertGrant({
      userId: profile.id,
      clientId: authorization.clientId,
      clientName: authorization.clientName,
      redirectHost: target.host,
      mfaVerified: isAdmin,
      requestId: requestId(),
    });
  } catch (error) {
    console.error("mcp.consent.grant_failed", {
      code: error instanceof McpStoreError ? error.code : null,
    });
    return {
      ok: false,
      message:
        error instanceof McpStoreError && error.code === "55000"
          ? "Agent access is switched off."
          : "The approval could not be saved. Start the connection again from your AI app.",
    };
  }
  redirect(destination);
}

export async function denyAgentAccess(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const authorizationId = parseAuthorizationId(formData.get("authorizationId"));
  if (!authorizationId) return { ok: false, message: START_AGAIN };

  const { decision, supabase } = await loadConsentState(authorizationId);
  if (
    (decision.kind !== "ask" &&
      decision.kind !== "continue" &&
      decision.kind !== "blocked") ||
    !supabase
  ) {
    return { ok: false, message: refusal(decision) };
  }
  const { authorization } = decision;

  // Supabase can only deny a request it has shown the details of, and showing
  // them approves the request by itself when a consent is on record. So it is
  // asked only when no consent is on record; otherwise the app is told "no"
  // directly and the untouched request runs out on its own.
  let destination: string | null = null;
  if (!authorization.consentOnRecord) {
    const details =
      await supabase.auth.oauth.getAuthorizationDetails(authorizationId);
    if (!details.error && details.data && !("redirect_url" in details.data)) {
      const denied = await supabase.auth.oauth.denyAuthorization(
        authorizationId,
        {
          skipBrowserRedirect: true,
        },
      );
      if (denied.error) logCode("mcp.consent.deny_failed", denied.error);
      destination = denied.data?.redirect_url ?? null;
    }
  }
  destination ??= denialRedirect(authorization);
  if (!destination) {
    return {
      ok: true,
      message: "Nothing was approved. You can close this page.",
    };
  }
  redirect(destination);
}
