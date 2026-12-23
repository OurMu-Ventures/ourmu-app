"use server";

import { requireAdmin } from "@/lib/auth";
import {
  acceptPartnerImport as acceptPartnerImportCommand,
  agreementVersionInput,
  bankInstructionsInput,
  campaignReleaseInput,
  claimLegacyPartner as claimLegacyPartnerCommand,
  closureResolutionInput,
  createAgreementVersion as createAgreementVersionCommand,
  createCycle as createCycleCommand,
  cycleInput,
  cycleStatusInput,
  cycleUpdateFieldsInput,
  cycleValidationMessage,
  importAcceptanceInput,
  jobInput,
  jobReconciliationInput,
  legacyPartnerLinkInput,
  maturityEmailSettingsInput,
  reconcileJobDelivery as reconcileJobDeliveryCommand,
  releasePartnerPortalWelcomeCampaign as releasePartnerPortalWelcomeCampaignCommand,
  resolveClosure as resolveClosureCommand,
  resolveMaturityCcReview as resolveMaturityCcReviewCommand,
  retryJob as retryJobCommand,
  saveBankInstructions as saveBankInstructionsCommand,
  saveMaturityEmailSettings as saveMaturityEmailSettingsCommand,
  sendPartnerPortalWelcomeTest as sendPartnerPortalWelcomeTestCommand,
  setCycleStatus as setCycleStatusCommand,
  updateCycle as updateCycleCommand,
} from "@/lib/commands/admin";
import { webContext } from "@/lib/commands/context";
import { toActionState } from "@/lib/commands/result";
import { dataOrThrow } from "@/lib/commands/web";
import { requestId } from "@/lib/db";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import type { ActionState } from "@/lib/validation";

// Thin wrappers: each checks the administrator's session, reads the form, and
// hands the work to its command in src/lib/commands/admin.ts.

function cycleFields(formData: FormData) {
  return {
    name: formData.get("name"),
    opensAt: formData.get("opensAt"),
    closesAt: formData.get("closesAt"),
    maturityDate: formData.get("maturityDate"),
    capacityUgx: formData.get("capacityUgx"),
    projectedReturnBps: formData.get("projectedReturnBps") ?? "3000",
  };
}

export async function createCycle(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const parsed = cycleInput.safeParse(cycleFields(formData));
  if (!parsed.success)
    return {
      ok: false,
      message: cycleValidationMessage(parsed.error),
    };
  return toActionState(
    await createCycleCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      parsed.data,
    ),
  );
}

export async function updateCycle(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const cycleId = cycleUpdateFieldsInput.shape.cycleId.safeParse(
    formData.get("cycleId"),
  );
  const parsed = cycleInput.safeParse(cycleFields(formData));
  if (!cycleId.success) return { ok: false, message: "Cycle not found." };
  if (!parsed.success)
    return {
      ok: false,
      message: cycleValidationMessage(parsed.error),
    };
  return toActionState(
    await updateCycleCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { ...parsed.data, cycleId: cycleId.data },
    ),
  );
}

export async function setCycleStatus(formData: FormData) {
  const adminProfile = await requireAdmin();
  const cycleId = cycleStatusInput.shape.cycleId.parse(formData.get("cycleId"));
  const status = cycleStatusInput.shape.status.parse(formData.get("status"));
  dataOrThrow(
    await setCycleStatusCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { cycleId, status },
    ),
  );
}

export async function createAgreementVersion(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const parsed = agreementVersionInput.safeParse({
    version: String(formData.get("version") ?? ""),
    title: String(formData.get("title") ?? ""),
    template: String(formData.get("template") ?? ""),
    legalConfirmation: formData.get("legalConfirmation"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message:
        "A complete legally approved template (at least 500 characters, no placeholders) and confirmation are required.",
    };
  return toActionState(
    await createAgreementVersionCommand(
      webContext.admin(adminProfile, { createAdminClient }),
      parsed.data,
    ),
  );
}

export async function saveBankInstructions(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const adminProfile = await requireAdmin();
  const text = (name: string) => String(formData.get(name) ?? "");
  const parsed = bankInstructionsInput.safeParse({
    bankName: text("bankName"),
    accountName: text("accountName"),
    accountNumber: text("accountNumber"),
    instructions: text("instructions"),
    branch: text("branch"),
    swiftCode: text("swiftCode"),
  });
  if (!parsed.success)
    return { ok: false, message: "Complete all required bank fields." };
  return toActionState(
    await saveBankInstructionsCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      parsed.data,
    ),
  );
}

export async function saveMaturityEmailSettings(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const contacts = String(formData.get("contacts") ?? "")
    .split(/[\s,;]+/)
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  const parsed = maturityEmailSettingsInput.safeParse({
    contacts: [...new Set(contacts)],
    enabled: formData.get("enabled") === "on",
  });
  if (!parsed.success) {
    return {
      ok: false,
      message:
        "Enter up to 10 valid email addresses; at least one is required when enabled.",
    };
  }
  return toActionState(
    await saveMaturityEmailSettingsCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      parsed.data,
    ),
  );
}

export async function resolveMaturityCcReview(
  _previousState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  void _previousState;
  const profile = await requireAdmin();
  const parsed = jobInput.safeParse({ jobId: formData.get("jobId") });
  if (!parsed.success)
    return { ok: false, message: "Choose a valid job to review." };
  return toActionState(
    await resolveMaturityCcReviewCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      parsed.data,
    ),
  );
}

export async function retryJob(formData: FormData) {
  const adminProfile = await requireAdmin();
  const jobId = jobInput.shape.jobId.parse(formData.get("jobId"));
  dataOrThrow(
    await retryJobCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { jobId },
    ),
  );
}

export async function reconcileJobDelivery(formData: FormData) {
  const adminProfile = await requireAdmin();
  const jobId = jobReconciliationInput.shape.jobId.parse(formData.get("jobId"));
  const outcome = jobReconciliationInput.shape.outcome.parse(
    formData.get("outcome"),
  );
  const notes = String(formData.get("notes") ?? "")
    .trim()
    .slice(0, 500);
  dataOrThrow(
    await reconcileJobDeliveryCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { jobId, outcome, notes },
    ),
  );
}

export async function sendPartnerPortalWelcomeTest() {
  const profile = await requireAdmin();
  return toActionState(
    await sendPartnerPortalWelcomeTestCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
    ),
  );
}

export async function releasePartnerPortalWelcomeCampaign(
  expectedCount: number,
) {
  const profile = await requireAdmin();
  const parsedCount =
    campaignReleaseInput.shape.expectedCount.safeParse(expectedCount);
  if (!parsedCount.success)
    return {
      ok: false,
      message: "Refresh the audience preview before releasing.",
    };
  const result = await releasePartnerPortalWelcomeCampaignCommand(
    webContext.admin(profile, { createAdminClient, createClient, requestId }),
    { expectedCount: parsedCount.data },
  );
  if (!result.ok) return { ok: false, message: result.message };
  return { ok: true, message: result.message, campaign: result.data.campaign };
}

export async function resolveClosure(formData: FormData) {
  const adminProfile = await requireAdmin();
  const closureId = closureResolutionInput.shape.closureId.parse(
    formData.get("closureId"),
  );
  const outcome = closureResolutionInput.shape.outcome.parse(
    formData.get("outcome"),
  );
  const notes = String(formData.get("notes") ?? "").trim();
  dataOrThrow(
    await resolveClosureCommand(
      webContext.admin(adminProfile, { createAdminClient, requestId }),
      { closureId, outcome, notes },
    ),
  );
}

export async function acceptPartnerImport(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = importAcceptanceInput.safeParse({
    batchId: formData.get("batchId"),
    confirmation: String(formData.get("confirmation") ?? "").trim(),
  });
  if (!parsed.success)
    return { ok: false, message: "Type ACCEPT IMPORT exactly." };
  return toActionState(
    await acceptPartnerImportCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      parsed.data,
    ),
  );
}

export async function claimLegacyPartner(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = legacyPartnerLinkInput.safeParse({
    partnerId: formData.get("partnerId"),
    email: formData.get("email"),
    phone: String(formData.get("phone") ?? ""),
    confirmation: String(formData.get("confirmation") ?? "").trim(),
  });
  if (!parsed.success)
    return {
      ok: false,
      message: "Enter a valid email and type LINK PARTNER exactly.",
    };
  return toActionState(
    await claimLegacyPartnerCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      parsed.data,
    ),
  );
}
