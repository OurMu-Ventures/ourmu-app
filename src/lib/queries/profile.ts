import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import { toBytea } from "@/lib/db";
import { fingerprintRequestValue } from "@/lib/security/crypto";

// Reads behind the partner's Profile pages, shared by the pages and the MCP
// tools. The owner filter is explicit on every query: pages pass the cookie
// session client where they did before (row-level security is then a second
// line), tools pass the service-role client, where this filter is the only
// line.

type Reader = Pick<CommandDb, "from">;

/** The person's next of kin as the profile form shows it, or null. */
export async function getNextOfKin(db: Reader, userId: string) {
  const { data } = await db
    .from("next_of_kin")
    .select("legal_name,relationship,phone,email,address")
    .eq("user_id", userId)
    .maybeSingle();
  return data ?? null;
}

/** The person's email contacts, primary first, then oldest first. */
export async function listAccountEmails(db: Reader, userId: string) {
  const { data } = await db
    .from("account_emails")
    .select("id,email,is_primary,verified_at")
    .eq("user_id", userId)
    .order("is_primary", { ascending: false })
    .order("created_at");
  return data ?? [];
}

/**
 * The person's own unfinished change of primary email, or null. Change
 * requests hold token hashes and no signed-in role can read them, so every
 * caller passes the service-role client; the token hash is never selected.
 */
export async function getPendingPrimaryEmailChange(db: Reader, userId: string) {
  const { data } = await db
    .from("primary_email_change_requests")
    .select("new_email,mode,expires_at")
    .eq("user_id", userId)
    .is("finalized_at", null)
    .order("requested_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

/** The person's standing reinvest authorization with its agreement, or null. */
export async function getStandingAuthorization(db: Reader, userId: string) {
  const { data } = await db
    .from("maturity_reinvest_authorizations")
    .select("id,authorized_at,revoked_at,agreement_versions(version,title)")
    .eq("investor_id", userId)
    .eq("scope", "all_portal")
    .maybeSingle();
  return data ?? null;
}

/** The agreement versions offered as standing terms, newest first. */
export async function listStandingAgreements(db: Reader) {
  const { data } = await db
    .from("agreement_versions")
    .select("id,version,title")
    .eq("is_legally_approved", true)
    .not("published_at", "is", null)
    .order("published_at", { ascending: false });
  return data ?? [];
}

export type PrimaryEmailConfirmation =
  | { kind: "invalid" }
  | { kind: "foreign" }
  | { kind: "complete" }
  | { kind: "expired"; expiresAt: string }
  | { kind: "ready"; token: string; newEmail: string; currentEmail: string };

/**
 * What a primary-email confirmation link stands for, for the person holding
 * it. Read-only: scanners and prefetchers that open the link cannot complete
 * the change. A link that belongs to another account answers "foreign" and
 * nothing about that account.
 */
export async function getPrimaryEmailConfirmation(
  db: Reader,
  userId: string,
  currentEmail: string,
  rawToken: unknown,
): Promise<PrimaryEmailConfirmation> {
  const token = typeof rawToken === "string" ? rawToken : "";
  if (!token || token.length > 200) return { kind: "invalid" };
  const { data: request } = await db
    .from("primary_email_change_requests")
    .select("user_id,new_email,mode,expires_at,finalized_at")
    .eq("token_hash", toBytea(fingerprintRequestValue("account-email", token)))
    .maybeSingle();
  if (!request || request.mode !== "new_address") return { kind: "invalid" };
  if (request.user_id !== userId) return { kind: "foreign" };
  if (request.finalized_at) return { kind: "complete" };
  if (request.expires_at && new Date(request.expires_at).getTime() <= Date.now())
    return { kind: "expired", expiresAt: request.expires_at };
  return { kind: "ready", token, newEmail: request.new_email, currentEmail };
}
