import "server-only";

import type { CommandDb } from "@/lib/commands/context";

// Reads behind Admin → Data imports, shared by the page and the MCP tools.

type Reader = Pick<CommandDb, "from">;

/** The columns the page shows for a batch. */
const BATCH_COLUMNS =
  "id,source_filename,staged_at,investment_count,partner_count,status,principal_total_ugx,return_total_ugx,payout_total_ugx";

/** Import batches, newest first. */
export function listImportBatches(db: Reader) {
  return db
    .from("import_batches")
    .select(BATCH_COLUMNS)
    .order("created_at", { ascending: false });
}

/** The legacy month-by-month financial summaries, oldest first. */
export function listLegacyMonthlySummaries(db: Reader) {
  return db
    .from("legacy_monthly_financial_summaries")
    .select(
      "id,month_label,entry_count,total_investment_ugx,partner_return_ugx,ourmu_receivable_ugx,profit_margin_ugx",
    )
    .order("month_start", { ascending: true });
}

/** One batch as the page shows it, or null. */
export async function getImportBatch(db: Reader, batchId: string) {
  const { data } = await db
    .from("import_batches")
    .select(BATCH_COLUMNS)
    .eq("id", batchId)
    .maybeSingle();
  return data ?? null;
}
