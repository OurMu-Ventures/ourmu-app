import "server-only";

import type { CommandDb } from "@/lib/commands/context";

// Reads of agreement texts and of the stored agreement and receipt PDFs,
// shared by the pages, the download actions and the MCP tools.
//
// `ownerId` is the person whose document it must be. The partner pages and
// every partner tool pass the caller's own id. Null means "any owner" and is
// only for callers that have already established an administrator.

type Reader = Pick<CommandDb, "from">;
type Signer = Pick<CommandDb, "from" | "storage">;

/** A legally approved, published agreement version as the review page shows it. */
export async function getParticipationAgreement(db: Reader, id: string) {
  const { data } = await db
    .from("agreement_versions")
    .select("title,version,template_markdown")
    .eq("id", id)
    .eq("is_legally_approved", true)
    .not("published_at", "is", null)
    .maybeSingle();
  return data ?? null;
}

/** The projected rate of a cycle that uses this agreement version, or null. */
export async function getAgreementCycleRate(
  db: Reader,
  agreementVersionId: string,
  cycleId: string,
) {
  const { data } = await db
    .from("investment_cycles")
    .select("projected_return_bps")
    .eq("id", cycleId)
    .eq("agreement_version_id", agreementVersionId)
    .maybeSingle();
  return data ?? null;
}

/**
 * A short-lived link to a generated investment agreement PDF, or null when
 * the agreement is not this owner's or its PDF is not ready.
 */
export async function agreementPdfUrl(
  db: Signer,
  input: { agreementId: string; ownerId: string | null; seconds: number },
) {
  let query = db
    .from("investment_agreements")
    .select("pdf_path,pdf_status,investor_id")
    .eq("id", input.agreementId);
  if (input.ownerId !== null) query = query.eq("investor_id", input.ownerId);
  const { data } = await query.single();
  if (!data?.pdf_path || data.pdf_status !== "ready") return null;
  const { data: signed } = await db.storage
    .from("agreements")
    .createSignedUrl(data.pdf_path, input.seconds);
  return signed?.signedUrl ?? null;
}

/**
 * A short-lived link to an existing receipt PDF, or null when the receipt is
 * not this owner's or its PDF is not ready. Never generates a missing PDF.
 */
export async function receiptPdfUrl(
  db: Signer,
  input: { receiptId: string; ownerId: string | null; seconds: number },
) {
  let query = db
    .from("investment_receipts")
    .select("pdf_path,pdf_status,investor_id")
    .eq("id", input.receiptId);
  if (input.ownerId !== null) query = query.eq("investor_id", input.ownerId);
  const { data } = await query.single();
  if (!data?.pdf_path || data.pdf_status !== "ready") return null;
  const { data: signed } = await db.storage
    .from("receipts")
    .createSignedUrl(data.pdf_path, input.seconds);
  return signed?.signedUrl ?? null;
}
