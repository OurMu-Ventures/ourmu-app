"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireAdmin, requireInvestor } from "@/lib/auth";
import { requestId } from "@/lib/db";
import { McpStoreError, revokeGrants, setMcpSettings } from "@/lib/mcp/store";
import { createClient } from "@/lib/supabase/server";
import type { ActionState } from "@/lib/validation";

// Managing which AI apps ("agents") may act for an account. A partner manages
// their own under Profile → Connected agents; administrators manage everyone's
// under Admin → Settings → Agent access.
//
// The portal's own grant row is what the MCP endpoint checks on every request,
// so marking it revoked takes effect at once.

const REVOKE_ALL_PHRASE = "REVOKE ALL";

/** Only stable provider codes are logged. */
function logCode(event: string, error: unknown) {
  const code =
    typeof error === "object" && error !== null
      ? ((error as { code?: unknown }).code ??
        (error as { status?: unknown }).status)
      : undefined;
  console.error(event, { code: code ?? "unknown" });
}

/**
 * Tell Supabase Auth to forget the signed-in person's consent for one app and
 * end that app's sessions, so the next connection asks again. Supabase offers
 * this only to the person themselves. Never throws: the portal's grant is
 * already revoked, which is what stops the app.
 */
async function forgetOwnConsent(clientId: string) {
  try {
    const supabase = await createClient();
    const { error } = await supabase.auth.oauth.revokeGrant({ clientId });
    // "Not found" means Supabase holds no consent for it: nothing to forget.
    if (error && (error as { status?: number }).status !== 404) {
      logCode("mcp.grant.supabase_revoke_failed", error);
    }
  } catch (error) {
    logCode("mcp.grant.supabase_revoke_failed", error);
  }
}

async function sessionIsAal2() {
  const supabase = await createClient();
  const { data: aal } =
    await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  return aal?.currentLevel === "aal2";
}

function storeFailure(error: unknown, fallback: string): ActionState {
  if (error instanceof McpStoreError && error.code === "42501") {
    return {
      ok: false,
      message: "Two-factor authentication is required for this action.",
    };
  }
  return { ok: false, message: fallback };
}

/** Partner: disconnect one of my own apps. */
export async function revokeOwnAgentAccess(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const clientId = z.uuid().safeParse(formData.get("clientId"));
  if (!clientId.success)
    return { ok: false, message: "Choose an app to disconnect." };
  let revoked: number;
  try {
    revoked = await revokeGrants({
      actorId: profile.id,
      adminAal2: false,
      userId: profile.id,
      clientId: clientId.data,
      reason: "Disconnected by the account holder",
      requestId: requestId(),
    });
  } catch (error) {
    return storeFailure(error, "The app could not be disconnected. Try again.");
  }
  await forgetOwnConsent(clientId.data);
  revalidatePath("/profile");
  return {
    ok: true,
    message: revoked
      ? "The app is disconnected and can no longer act for you."
      : "That app was already disconnected.",
  };
}

/** Administrator: disconnect one app from one account. */
export async function adminRevokeAgentAccess(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = z.object({ userId: z.uuid(), clientId: z.uuid() }).safeParse({
    userId: formData.get("userId"),
    clientId: formData.get("clientId"),
  });
  if (!parsed.success)
    return { ok: false, message: "Choose a connection to revoke." };
  let revoked: number;
  try {
    revoked = await revokeGrants({
      actorId: profile.id,
      adminAal2: await sessionIsAal2(),
      userId: parsed.data.userId,
      clientId: parsed.data.clientId,
      reason: "Revoked by an administrator",
      requestId: requestId(),
    });
  } catch (error) {
    return storeFailure(error, "The connection could not be revoked.");
  }
  if (parsed.data.userId === profile.id)
    await forgetOwnConsent(parsed.data.clientId);
  revalidatePath("/admin/settings");
  return {
    ok: true,
    message: revoked
      ? "Revoked. The app must be approved again before it can act for that account."
      : "That connection was already revoked.",
  };
}

/** Administrator: disconnect every app from every account. */
export async function adminRevokeAllAgentAccess(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  if (String(formData.get("confirmation") ?? "").trim() !== REVOKE_ALL_PHRASE) {
    return {
      ok: false,
      message: `Type ${REVOKE_ALL_PHRASE} to confirm.`,
      fieldErrors: { confirmation: [`Type ${REVOKE_ALL_PHRASE}.`] },
    };
  }
  let revoked: number;
  try {
    revoked = await revokeGrants({
      actorId: profile.id,
      adminAal2: await sessionIsAal2(),
      userId: null,
      clientId: null,
      reason: "All agent access revoked by an administrator",
      requestId: requestId(),
    });
  } catch (error) {
    return storeFailure(error, "Agent access could not be revoked.");
  }
  revalidatePath("/admin/settings");
  return {
    ok: true,
    message:
      revoked === 1
        ? "1 connection revoked."
        : `${revoked} connections revoked. Each app must be approved again before it can act.`,
  };
}

/** Administrator: the switch that turns agent access on or off for everyone. */
export async function setAgentAccessEnabled(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const enabled = z.enum(["true", "false"]).safeParse(formData.get("enabled"));
  if (!enabled.success) return { ok: false, message: "Choose on or off." };
  try {
    await setMcpSettings({
      adminId: profile.id,
      adminAal2: await sessionIsAal2(),
      enabled: enabled.data === "true",
      requestId: requestId(),
    });
  } catch (error) {
    return storeFailure(error, "The setting could not be changed.");
  }
  revalidatePath("/admin/settings");
  return {
    ok: true,
    message:
      enabled.data === "true"
        ? "Agent access is on. Approved apps can act for their accounts."
        : "Agent access is off. No app can act for anyone until it is switched on again.",
  };
}
