"use server";

import { requireAdmin } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import {
  completeOfflineReinvestment as completeOfflineReinvestmentCommand,
  offlineRevocationInput,
  recordOfflineReinvestment as recordOfflineReinvestmentCommand,
  revokeOfflineReinvestment as revokeOfflineReinvestmentCommand,
} from "@/lib/commands/offline-reinvestment";
import { toActionState } from "@/lib/commands/result";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  offlineCompletionSchema,
  offlineReinvestmentSchema,
} from "@/lib/offline-reinvestment";
import type { ActionState } from "@/lib/validation";

async function administrator() {
  const profile = await requireAdmin();
  const client = await createClient();
  const { data, error } =
    await client.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error || data?.currentLevel !== "aal2") return null;
  return profile;
}

type Administrator = NonNullable<Awaited<ReturnType<typeof administrator>>>;

const context = (profile: Administrator) =>
  webContext.admin(profile, { createAdminClient, createClient, requestId });

export async function recordOfflineReinvestment(
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  const profile = await administrator();
  if (!profile)
    return {
      ok: false,
      message: "Complete administrator two-factor authentication first.",
    };
  const parsed = offlineReinvestmentSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    return {
      ok: false,
      message: "Complete the evidence details and all verification checks.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  return toActionState(
    await recordOfflineReinvestmentCommand(context(profile), parsed.data),
  );
}

export async function completeOfflineReinvestment(
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  const profile = await administrator();
  if (!profile)
    return {
      ok: false,
      message: "Complete administrator two-factor authentication first.",
    };
  const parsed = offlineCompletionSchema.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    return { ok: false, message: "Type REINVEST to confirm completion." };
  return toActionState(
    await completeOfflineReinvestmentCommand(context(profile), parsed.data),
  );
}

export async function revokeOfflineReinvestment(
  _: ActionState,
  form: FormData,
): Promise<ActionState> {
  const profile = await administrator();
  if (!profile)
    return {
      ok: false,
      message: "Complete administrator two-factor authentication first.",
    };
  const parsed = offlineRevocationInput.safeParse(Object.fromEntries(form));
  if (!parsed.success)
    return {
      ok: false,
      message: "Enter a revocation reason of 10–2000 characters.",
    };
  return toActionState(
    await revokeOfflineReinvestmentCommand(context(profile), parsed.data),
  );
}
