"use server";

import { requireAdmin } from "@/lib/auth";
import {
  adminPayoutDestinationInput,
  saveAdminPayoutDestination as saveAdminPayoutDestinationCommand,
} from "@/lib/commands/admin-payout";
import { webContext } from "@/lib/commands/context";
import { toActionState } from "@/lib/commands/result";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { ActionState } from "@/lib/validation";

export async function saveAdminPayoutDestination(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const supabase = await createClient();
  const { data: aal, error: aalError } =
    await supabase.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aalError || aal?.currentLevel !== "aal2")
    return {
      ok: false,
      message: "Complete administrator two-factor authentication first.",
    };
  const parsed = adminPayoutDestinationInput.safeParse(
    Object.fromEntries(
      [
        "instructionId",
        "channel",
        "providerLabel",
        "accountName",
        "referenceSource",
        "accountReference",
        "verificationMethod",
        "offlineVerified",
      ].map((key) => [key, formData.get(key) ?? ""]),
    ),
  );
  if (!parsed.success)
    return {
      ok: false,
      message: "Enter the destination and confirm offline verification.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  return toActionState(
    await saveAdminPayoutDestinationCommand(
      webContext.admin(profile, { createAdminClient, requestId }),
      parsed.data,
    ),
  );
}
