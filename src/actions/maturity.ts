"use server";

import { headers } from "next/headers";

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
