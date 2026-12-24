"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { z } from "zod";

import { requireAdmin, requireInvestor } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import {
  acceptStandingTerms as acceptStandingTermsCommand,
  beginMaturityProcessing as beginMaturityProcessingCommand,
  confirmMaturityAmounts as confirmMaturityAmountsCommand,
  fulfillMaturityInstruction as fulfillMaturityInstructionCommand,
  maturityConfirmInput,
  maturityFulfillmentInput,
  maturityReopenInput,
  reopenMaturityInstruction as reopenMaturityInstructionCommand,
  revokeStandingTerms as revokeStandingTermsCommand,
  standingTermsInput,
  submitMaturityInstruction as submitMaturityInstructionCommand,
} from "@/lib/commands/maturity";
import { toActionState } from "@/lib/commands/result";
import { dataOrThrow } from "@/lib/commands/web";
import { requestId, toBytea } from "@/lib/db";
import { fingerprintRequestValue } from "@/lib/security/crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  maturityInstructionSchema,
  maturityInstructionValidationMessage,
  type ActionState,
} from "@/lib/validation";

export async function submitMaturityInstruction(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const parsed = maturityInstructionSchema.safeParse({
    investmentId: formData.get("investmentId"),
    choice: formData.get("choice"),
    requestedWithdrawalUgx: formData.get("requestedWithdrawalUgx") ?? undefined,
    payoutDestinationId: formData.get("payoutDestinationId") ?? "",
    channel: formData.get("channel") ?? undefined,
    providerLabel: formData.get("providerLabel") ?? undefined,
    accountName: formData.get("accountName") ?? undefined,
    accountReference: formData.get("accountReference") ?? undefined,
    destinationConfirmed: formData.get("destinationConfirmed") ?? "",
    targetCycleId: formData.get("targetCycleId") ?? "",
    expectedAgreementVersionId:
      formData.get("expectedAgreementVersionId") ?? "",
    agreementAccepted: formData.get("agreementAccepted") ?? "",
  });
  if (!parsed.success)
    return {
      ok: false,
      message: maturityInstructionValidationMessage(parsed.error),
    };
  // The basis the partner was shown; the database rejects a stale page.
  const expectedBasis = formData.get("expectedReturnBasis");
  const expectedBpsRaw = String(formData.get("expectedActualReturnBps") ?? "");
  const expectedBps = /^\d{1,6}$/.test(expectedBpsRaw)
    ? Number(expectedBpsRaw)
    : null;
  if (
    (expectedBasis !== "actual" && expectedBasis !== "projected") ||
    (expectedBasis === "actual") !== (expectedBps !== null)
  )
    return {
      ok: false,
      message:
        "Reload this page to review the current amounts before recording your choice.",
    };
  return toActionState(
    await submitMaturityInstructionCommand(
      webContext.investor(profile, {
        createAdminClient,
        requestId,
        headers,
        toBytea,
        fingerprintRequestValue,
      }),
      {
        ...parsed.data,
        expectedReturnBasis: expectedBasis,
        expectedActualReturnBps: expectedBps,
      },
    ),
  );
}

export async function beginMaturityProcessing(formData: FormData) {
  const profile = await requireAdmin();
  const instructionId = String(formData.get("instructionId") ?? "");
  dataOrThrow(
    await beginMaturityProcessingCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      { instructionId },
    ),
  );
}

export async function fulfillMaturityInstruction(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = maturityFulfillmentInput.safeParse({
    instructionId: formData.get("instructionId"),
    actualRoiUgx: formData.get("actualRoiUgx") ?? undefined,
    payoutReference: formData.get("payoutReference") ?? "",
    destinationVerified: formData.get("destinationVerified") ?? "",
    confirmation: formData.get("confirmation"),
    intent: formData.get("intent"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message:
        "Check the actual ROI (zero or more), then review and confirm completion.",
    };
  return toActionState(
    await fulfillMaturityInstructionCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      parsed.data,
    ),
  );
}

const inPersonConfirmationInput = z.object({
  instructionId: z.uuid(),
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
  targetCycleId: z.uuid(),
  reinvestUgx: z.string().regex(/^\d+(?:\.\d{1,2})?$/).transform(Number)
    .refine((amount) => Number.isFinite(amount) && amount > 0),
  confirmedOn: z.iso.date(),
  staffWitness: z.string().trim().min(3).max(160),
  evidenceReference: z.string().trim().min(5).max(500),
  attested: z.literal("yes"),
});

export async function recordInPersonMaturityConfirmation(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = inPersonConfirmationInput.safeParse({
    instructionId: formData.get("instructionId"),
    expectedUpdatedAt: formData.get("expectedUpdatedAt"),
    targetCycleId: formData.get("targetCycleId"),
    reinvestUgx: formData.get("reinvestUgx"),
    confirmedOn: formData.get("confirmedOn"),
    staffWitness: formData.get("staffWitness"),
    evidenceReference: formData.get("evidenceReference"),
    attested: formData.get("attested"),
  });
  if (!parsed.success)
    return { ok: false, message: "Enter the confirmation date, witness and evidence reference, and verify the partner’s consent." };

  const ctx = webContext.admin(profile, { createAdminClient, createClient, requestId });
  if (!(await ctx.mfa()))
    return { ok: false, message: "Complete administrator two-factor authentication first." };

  const input = parsed.data;
  const { error } = await ctx.db.rpc("record_in_person_maturity_confirmation", {
    p_admin_id: ctx.userId,
    p_admin_aal2: true,
    p_instruction_id: input.instructionId,
    p_expected_updated_at: input.expectedUpdatedAt,
    p_target_cycle_id: input.targetCycleId,
    p_reinvest_ugx: input.reinvestUgx,
    p_confirmed_on: input.confirmedOn,
    p_staff_witness: input.staffWitness,
    p_evidence_reference: input.evidenceReference,
    p_request_id: ctx.newRequestId(),
  });
  if (error)
    return {
      ok: false,
      message: error.code === "40001" || error.code === "23514" || error.code === "22023"
        ? error.message
        : "The in-person confirmation could not be recorded.",
    };

  revalidatePath("/admin/maturities");
  revalidatePath("/admin/audit");
  revalidatePath("/investments", "layout");
  revalidatePath("/dashboard");
  return { ok: true, message: "In-person confirmation recorded. Review completion to settle the reinvestment." };
}

export async function confirmMaturityAmounts(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const parsed = maturityConfirmInput.safeParse({
    instructionId: formData.get("instructionId"),
  });
  if (!parsed.success)
    return { ok: false, message: "The confirmation could not be recorded." };
  return toActionState(
    await confirmMaturityAmountsCommand(
      webContext.investor(profile, { createAdminClient, requestId }),
      parsed.data,
    ),
  );
}

export async function reopenMaturityInstruction(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireAdmin();
  const parsed = maturityReopenInput.safeParse({
    instructionId: formData.get("instructionId"),
    notes: formData.get("notes"),
  });
  if (!parsed.success)
    return {
      ok: false,
      message: "Explain the resolution so the partner can revise.",
    };
  return toActionState(
    await reopenMaturityInstructionCommand(
      webContext.admin(profile, { createAdminClient, createClient, requestId }),
      parsed.data,
    ),
  );
}

export async function acceptStandingTerms(
  _: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const profile = await requireInvestor();
  const parsed = standingTermsInput.safeParse({
    agreementVersionId: formData.get("agreementVersionId"),
  });
  if (!parsed.success)
    return { ok: false, message: "Select the standing terms to accept." };
  return toActionState(
    await acceptStandingTermsCommand(
      webContext.investor(profile, {
        createAdminClient,
        requestId,
        headers,
        toBytea,
        fingerprintRequestValue,
      }),
      parsed.data,
    ),
  );
}

export async function revokeStandingTerms() {
  const profile = await requireInvestor();
  dataOrThrow(
    await revokeStandingTermsCommand(
      webContext.investor(profile, { createAdminClient, requestId }),
    ),
  );
}
