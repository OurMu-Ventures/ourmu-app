"use server";

import { requireAdmin, requireInvestor } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { redirect } from "next/navigation";
import { z } from "zod";
import { webContext } from "@/lib/commands/context";
import {
  adminReceiptDocument,
  issueInvestmentReceipt,
} from "@/lib/commands/receipts";
import { toActionState } from "@/lib/commands/result";
import { receiptPdfUrl } from "@/lib/queries/documents";
import type { ActionState } from "@/lib/validation";

export async function downloadInvestmentReceipt(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const parsed = z.uuid().safeParse(formData.get("investmentId"));
  if (!parsed.success)
    return { ok: false, message: "Investment unavailable. Refresh and try again." };

  const result = await issueInvestmentReceipt(
    webContext.investor(profile, { createAdminClient }),
    { investmentId: parsed.data },
  );
  if (!result.ok) return toActionState(result);
  redirect(result.data.url);
}

// Admin download of an existing receipt PDF. The short-lived link is minted
// on click, so a storage problem never blocks the page that lists receipts.
// Read-only: generating a missing PDF stays with the partner and job flows.
export async function downloadAdminReceipt(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = z.uuid().safeParse(formData.get("receiptId"));
  if (!parsed.success)
    return { ok: false, message: "Receipt unavailable. Refresh and try again." };

  const result = await adminReceiptDocument(
    webContext.admin(profile, { createAdminClient }),
    { receiptId: parsed.data },
  );
  if (!result.ok) return toActionState(result);
  redirect(result.data.url);
}

export async function getReceiptDownloadUrl(receiptId: string) {
  const profile = await requireInvestor();
  // An administrator may open any partner's receipt; a partner only their own.
  return receiptPdfUrl(createAdminClient(), {
    receiptId,
    ownerId: profile.role !== "admin" ? profile.id : null,
    seconds: 60,
  });
}
