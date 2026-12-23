import { revalidatePath } from "next/cache";

import type { AdminCtx, InvestorCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { ensureReceiptPdf } from "@/lib/receipts/generate";

export {
  issueReceiptInput,
  receiptDocumentInput,
} from "@/lib/commands/receipts.input";

// Commands behind src/actions/receipts.ts.

export type ReceiptDocument = {
  url: string;
  receiptId: string;
  receiptNumber: string;
};

/**
 * Makes sure one of the caller's own investments has its receipt and the
 * receipt has its PDF, then signs a short-lived download link. A write: for an
 * active investment without a receipt it allocates the receipt number, and it
 * generates and stores a missing PDF. It never sends an email.
 */
export async function issueInvestmentReceipt(
  ctx: InvestorCtx,
  input: { investmentId: string },
  options: { seconds?: number } = {},
): Promise<CommandResult<ReceiptDocument>> {
  const unavailable = fail(
    "receipt_not_prepared",
    "Could not prepare your receipt. Please try Download receipt again. If the problem continues, contact OURMU staff.",
    { retryable: true },
  );
  let document: ReceiptDocument;
  try {
    const admin = ctx.db;
    // The RPC is the authoritative minting gate: only active investments can
    // issue a missing receipt. Existing receipts remain retrievable after
    // maturity. Keep this distinction in the RPC if more UI states use it.
    // It also checks ownership and serializes issuance.
    // Both IDs come from trusted authentication/validated input, never a
    // caller-supplied receipt snapshot or investor ID.
    const { data: receiptId, error: issueError } = await admin.rpc(
      "ensure_investment_receipt",
      { p_investor_id: ctx.userId, p_investment_id: input.investmentId },
    );
    if (issueError || !receiptId) return unavailable;
    const { data: receipt, error: readError } = await admin
      .from("investment_receipts")
      .select(
        "id,investment_id,investor_id,source,receipt_number,is_test,partner_name,partner_phone,company_name,company_address,amount_ugx,transaction_date,account_description,investment_account_name,payment_reference,deposit_amount_ugx,deposit_allocation_count,original_investment_id,pdf_status,pdf_path,template_version",
      )
      .eq("id", receiptId)
      .eq("investment_id", input.investmentId)
      .eq("investor_id", ctx.userId)
      .single();
    if (readError || !receipt) return unavailable;
    const ready = await ensureReceiptPdf(admin, receipt);
    if (!ready.pdf_path) return unavailable;
    const { data: signed, error: signError } = await admin.storage
      .from("receipts")
      .createSignedUrl(ready.pdf_path, options.seconds ?? 60, {
        download: `${ready.receipt_number}.pdf`,
      });
    if (signError || !signed?.signedUrl) return unavailable;
    document = {
      url: signed.signedUrl,
      receiptId: ready.id,
      receiptNumber: ready.receipt_number,
    };
  } catch {
    return unavailable;
  }
  revalidatePath(`/investments/${input.investmentId}`);
  return ok("Receipt ready.", document);
}

/**
 * A short-lived download link to any existing receipt PDF, for an
 * administrator. Read-only: generating a missing PDF stays with the partner
 * and job flows.
 */
export async function adminReceiptDocument(
  ctx: AdminCtx,
  input: { receiptId: string },
  options: { seconds?: number } = {},
): Promise<CommandResult<ReceiptDocument>> {
  const unavailable = fail(
    "receipt_not_prepared",
    "Could not prepare this receipt. Please try again.",
  );
  try {
    const admin = ctx.db;
    const { data: receipt, error } = await admin
      .from("investment_receipts")
      .select("pdf_path,pdf_status,receipt_number")
      .eq("id", input.receiptId)
      .single();
    if (error || !receipt?.pdf_path || receipt.pdf_status !== "ready")
      return unavailable;
    const { data: signed, error: signError } = await admin.storage
      .from("receipts")
      .createSignedUrl(receipt.pdf_path, options.seconds ?? 60, {
        download: `${receipt.receipt_number}.pdf`,
      });
    if (signError || !signed?.signedUrl) return unavailable;
    return ok("Receipt ready.", {
      url: signed.signedUrl,
      receiptId: input.receiptId,
      receiptNumber: receipt.receipt_number,
    });
  } catch {
    return unavailable;
  }
}
