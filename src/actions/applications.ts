"use server";

import { requireAdmin } from "@/lib/auth";
import {
  approveApplication as approveApplicationCommand,
  createInvitation as createInvitationCommand,
  reissueInvitation as reissueInvitationCommand,
  rejectApplication as rejectApplicationCommand,
  revokeInvitation as revokeInvitationCommand,
  submitApplication as submitApplicationCommand,
} from "@/lib/commands/applications";
import { webContext } from "@/lib/commands/context";
import { toActionState } from "@/lib/commands/result";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  applicationSchema,
  invitationSchema,
  type ActionState,
} from "@/lib/validation";

export async function createInvitation(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const parsed = invitationSchema.safeParse({ email: formData.get("email") });
  if (!parsed.success)
    return { ok: false, message: "Enter a valid email address." };
  return toActionState(
    await createInvitationCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      parsed.data,
    ),
  );
}

export async function revokeInvitation(
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const invitationId = String(formData.get("invitationId") ?? "");
  return toActionState(
    await revokeInvitationCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { invitationId },
    ),
  );
}

export async function reissueInvitation(
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const invitationId = String(formData.get("invitationId") ?? "");
  return toActionState(
    await reissueInvitationCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { invitationId },
    ),
  );
}

export async function submitApplication(
  token: string,
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = applicationSchema.safeParse({
    legalName: formData.get("legalName"),
    email: formData.get("email"),
    phone: formData.get("phone"),
    dateOfBirth: formData.get("dateOfBirth"),
    nin: formData.get("nin"),
    address: formData.get("address"),
    district: formData.get("district"),
    country: formData.get("country"),
    consent: formData.get("consent"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message: "Review the highlighted information and try again.",
      fieldErrors: parsed.error.flatten().fieldErrors,
    };
  return toActionState(await submitApplicationCommand(token, parsed.data));
}

export async function approveApplication(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const reviewer = await requireAdmin();
  const applicationId = String(formData.get("applicationId") ?? "");
  const verificationReference = String(
    formData.get("verificationReference") ?? "",
  ).trim();
  const notes = String(formData.get("notes") ?? "").trim();
  if (!verificationReference)
    return {
      ok: false,
      message: "A non-sensitive KYC verification reference is required.",
    };
  return toActionState(
    await approveApplicationCommand(
      webContext.admin(reviewer, { createAdminClient, requestId }),
      { applicationId, verificationReference, notes },
      // The first sign-in link is requested through the session client, as before.
      { signInLinkClient: createClient },
    ),
  );
}

export async function rejectApplication(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const reviewer = await requireAdmin();
  const applicationId = String(formData.get("applicationId") ?? "");
  const reference = String(formData.get("verificationReference") ?? "").trim();
  const notes = String(formData.get("notes") ?? "").trim();
  if (!reference)
    return { ok: false, message: "A verification reference is required." };
  return toActionState(
    await rejectApplicationCommand(
      webContext.admin(reviewer, { createAdminClient, requestId }),
      { applicationId, verificationReference: reference, notes },
    ),
  );
}
