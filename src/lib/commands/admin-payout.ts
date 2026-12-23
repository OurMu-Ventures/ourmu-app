import { revalidatePath } from "next/cache";

import type { AdminCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { publicError, toBytea } from "@/lib/db";
import { encryptPayoutReference } from "@/lib/security/crypto";

import type { AdminPayoutDestinationInput } from "@/lib/commands/admin-payout.input";

export { adminPayoutDestinationInput } from "@/lib/commands/admin-payout.input";

// Commands behind src/actions/admin-payout.ts.

/**
 * Saves a payout destination an administrator verified offline for a pending
 * maturity instruction. The account reference is encrypted here; no plaintext
 * reaches the database function.
 *
 * The caller has already established two-factor authentication, as the form
 * always required before anything else: the Server Action by its own early
 * return, a tool by refusing before it calls this.
 */
export async function saveAdminPayoutDestination(
  ctx: AdminCtx,
  input: AdminPayoutDestinationInput,
): Promise<CommandResult<{ instructionId: string; needsResolution: boolean }>> {
  const admin = ctx.db;
  const { data: instruction, error: instructionError } = await admin
    .from("maturity_instructions")
    .select("investor_id,status")
    .eq("id", input.instructionId)
    .maybeSingle();
  if (instructionError || !instruction || instruction.status !== "requested")
    return fail(
      "instruction_not_pending",
      "Only a pending, unlocked maturity request can receive a payout destination.",
    );
  let accountReference = input.accountReference;
  let profileUpdatedAt: string | null = null;
  if (input.referenceSource === "profile_phone") {
    const { data: partner, error } = await admin
      .from("profiles")
      .select("phone,updated_at")
      .eq("id", instruction.investor_id)
      .maybeSingle();
    if (error || !partner?.phone)
      return fail(
        "partner_phone_missing",
        "The partner has no phone number on file. Enter the verified account reference instead.",
      );
    accountReference = partner.phone;
    profileUpdatedAt = partner.updated_at;
  }
  let envelope: ReturnType<typeof encryptPayoutReference>;
  try {
    envelope = encryptPayoutReference(accountReference);
  } catch {
    return fail(
      "destination_not_secured",
      "The payout destination could not be secured. No changes were saved.",
    );
  }
  const { data, error } = await admin.rpc(
    "save_admin_maturity_payout_destination",
    {
      p_admin_id: ctx.userId,
      p_admin_aal2: true,
      p_instruction_id: input.instructionId,
      p_request_id: ctx.newRequestId(),
      p_verification_method: input.verificationMethod,
      p_reference_source: input.referenceSource,
      p_expected_profile_updated_at: profileUpdatedAt,
      p_destination: {
        channel: input.channel,
        provider_label: input.providerLabel,
        account_name: input.accountName,
        account_ref_ciphertext: toBytea(envelope.ciphertext),
        account_ref_iv: toBytea(envelope.iv),
        account_ref_auth_tag: toBytea(envelope.authTag),
        account_ref_fingerprint: toBytea(envelope.fingerprint),
        account_last_four: envelope.lastFour,
        key_version: envelope.keyVersion,
      },
    },
  );
  if (error)
    return fail(
      "destination_not_saved",
      publicError(
        error,
        "The verified destination could not be saved. No changes were made.",
      ),
    );
  revalidatePath("/admin/maturities");
  revalidatePath("/investments");
  const result = data as { needs_resolution?: boolean } | null;
  return ok(
    result?.needs_resolution
      ? "Verified payout destination saved. Other resolution holds remain; review them before processing."
      : "Verified payout destination saved. The request is ready to begin processing. No payment or reinvestment has been executed.",
    {
      instructionId: input.instructionId,
      needsResolution: Boolean(result?.needs_resolution),
    },
  );
}
