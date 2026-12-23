"use server";

import { requireAdmin } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import {
  cycleReturnPreviewInput,
  cycleReturnRecordInput,
  INVALID_PERCENT,
  previewCycleActualReturn as previewCycleActualReturnCommand,
  recordCycleActualReturn as recordCycleActualReturnCommand,
} from "@/lib/commands/cycle-returns";
import type { CycleReturnPreview as Preview } from "@/lib/commands/cycle-returns.input";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { ActionState } from "@/lib/validation";

export type CycleReturnPreview = Preview;

export type CycleReturnState = ActionState & {
  preview?: CycleReturnPreview;
  savedRequestId?: string;
};

async function hasAal2() {
  const supabase = await createClient();
  const { data, error } =
    await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  return !error && data?.currentLevel === "aal2";
}

type Administrator = Awaited<ReturnType<typeof requireAdmin>>;

const context = (profile: Administrator) =>
  webContext.admin(profile, { createAdminClient, createClient, requestId });

export async function previewCycleActualReturn(
  _: CycleReturnState,
  formData: FormData,
): Promise<CycleReturnState> {
  const profile = await requireAdmin();
  if (!(await hasAal2()))
    return {
      ok: false,
      message: "Complete administrator two-factor authentication first.",
    };
  const parsed = cycleReturnPreviewInput.safeParse({
    cycleId: formData.get("cycleId"),
    actualReturnPercent: formData.get("actualReturnPercent") ?? "",
  });
  if (!parsed.success) return { ok: false, message: INVALID_PERCENT };
  const result = await previewCycleActualReturnCommand(
    context(profile),
    parsed.data,
  );
  if (!result.ok) return { ok: false, message: result.message };
  return { ok: true, message: result.message, preview: result.data };
}

export async function recordCycleActualReturn(
  previous: CycleReturnState,
  formData: FormData,
): Promise<CycleReturnState> {
  const profile = await requireAdmin();
  if (!(await hasAal2()))
    return {
      ok: false,
      message: "Complete administrator two-factor authentication first.",
      preview: previous.preview,
    };
  const parsed = cycleReturnRecordInput.safeParse(
    Object.fromEntries(
      [
        "cycleId",
        "actualReturnBps",
        "expectedRevision",
        "expectedInvestmentCount",
        "expectedPrincipalUgx",
        "requestId",
        "confirmed",
      ].map((key) => [key, formData.get(key) ?? ""]),
    ),
  );
  if (!parsed.success)
    return {
      ok: false,
      message: "Confirm the previewed totals before saving the actual return.",
      preview: previous.preview,
    };
  const result = await recordCycleActualReturnCommand(
    context(profile),
    parsed.data,
  );
  if (!result.ok)
    return {
      ok: false,
      message: result.message,
      // As before: a two-factor refusal keeps the preview on screen, a
      // database refusal does not.
      ...(result.code === "two_factor_required"
        ? { preview: previous.preview }
        : {}),
    };
  return {
    ok: true,
    savedRequestId: result.data.requestId,
    message: result.message,
  };
}
