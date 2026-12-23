"use server";

import { requireInvestor } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import {
  addAccountEmail as addAccountEmailCommand,
  confirmPrimaryEmailChange as confirmPrimaryEmailChangeCommand,
  promoteAdditionalEmail as promoteAdditionalEmailCommand,
  removeAccountEmail as removeAccountEmailCommand,
  requestAccountClosure as requestAccountClosureCommand,
  requestPrimaryEmailChange as requestPrimaryEmailChangeCommand,
  resendAccountEmailVerification as resendAccountEmailVerificationCommand,
  saveNextOfKin as saveNextOfKinCommand,
} from "@/lib/commands/profile";
import { EFFECT_SIGN_OUT_EVERYWHERE, toActionState } from "@/lib/commands/result";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { nextOfKinSchema, type ActionState } from "@/lib/validation";

// Each action checks who is calling and hands the form's values to its
// command in src/lib/commands/profile.ts. The email-contact commands make
// their own refusals (partner accounts only, a fresh sign-in, then the input)
// in the order these actions always made them.

type Profile = Awaited<ReturnType<typeof requireInvestor>>;

/** `createClient` is what the fresh sign-in check reads the session with. */
function contextFor(profile: Profile) {
  return webContext.investor(profile, {
    createAdminClient,
    createClient,
    requestId,
  });
}

export async function requestPrimaryEmailChange(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  return toActionState(
    await requestPrimaryEmailChangeCommand(contextFor(profile), {
      email: formData.get("email"),
    }),
  );
}

export async function promoteAdditionalEmail(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  return toActionState(
    await promoteAdditionalEmailCommand(contextFor(profile), {
      emailId: formData.get("emailId"),
    }),
  );
}

export async function confirmPrimaryEmailChange(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  return toActionState(
    await confirmPrimaryEmailChangeCommand(contextFor(profile), {
      token: String(formData.get("token") ?? ""),
    }),
  );
}

export async function addAccountEmail(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  return toActionState(
    await addAccountEmailCommand(contextFor(profile), {
      email: formData.get("email"),
    }),
  );
}

export async function resendAccountEmailVerification(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  return toActionState(
    await resendAccountEmailVerificationCommand(contextFor(profile), {
      emailId: formData.get("emailId"),
    }),
  );
}

export async function removeAccountEmail(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  return toActionState(
    await removeAccountEmailCommand(contextFor(profile), {
      emailId: formData.get("emailId"),
    }),
  );
}

export async function saveNextOfKin(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const parsed = nextOfKinSchema.safeParse({
    legalName: formData.get("legalName"),
    relationship: formData.get("relationship"),
    phone: formData.get("phone"),
    email: formData.get("email"),
    address: formData.get("address"),
  });
  if (!parsed.success)
    return { ok: false, message: "Complete all required next-of-kin fields." };
  return toActionState(
    await saveNextOfKinCommand(contextFor(profile), parsed.data),
  );
}

export async function requestAccountClosure(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const reason = String(formData.get("reason") ?? "")
    .trim()
    .slice(0, 1000);
  const result = await requestAccountClosureCommand(contextFor(profile), {
    reason,
  });
  // The command disabled access; ending every session is the caller's part.
  if (result.ok && result.effects?.includes(EFFECT_SIGN_OUT_EVERYWHERE)) {
    const supabase = await createClient();
    await supabase.auth.signOut({ scope: "global" });
  }
  return toActionState(result);
}
