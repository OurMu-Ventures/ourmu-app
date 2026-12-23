"use server";

import { redirect } from "next/navigation";

import { requireAdmin } from "@/lib/auth";
import { parseDepositAllocationForm } from "@/lib/bank-deposits";
import { allocateBankDeposit as allocateBankDepositCommand } from "@/lib/commands/bank-deposits";
import { webContext } from "@/lib/commands/context";
import { toActionState } from "@/lib/commands/result";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { ActionState } from "@/lib/validation";

// The request ID comes from the rendered form, so a retry or double submit
// replays the original allocation instead of posting the deposit twice.
export async function allocateBankDeposit(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = parseDepositAllocationForm(formData);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  const result = await allocateBankDepositCommand(
    webContext.admin(profile, { createAdminClient, createClient }),
    parsed.input,
  );
  if (!result.ok) return toActionState(result);
  redirect(
    `/admin/deposits?allocated=${result.data.depositId}#allocation-success`,
  );
}
