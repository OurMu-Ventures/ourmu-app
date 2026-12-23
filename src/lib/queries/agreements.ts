import "server-only";

import type { CommandDb } from "@/lib/commands/context";

// Reads of published agreement versions, shared by the MCP tools.

type Reader = Pick<CommandDb, "from">;

/**
 * One legally approved, published agreement version (the ones the profile
 * page offers as standing terms), or null.
 */
export async function getPublishedAgreementVersion(db: Reader, id: string) {
  const { data } = await db
    .from("agreement_versions")
    .select("id,version,title,content_hash")
    .eq("id", id)
    .eq("is_legally_approved", true)
    .not("published_at", "is", null)
    .maybeSingle();
  return data ?? null;
}
