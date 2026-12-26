import "server-only";

import { cycleActualReturnUgx } from "@/lib/actual-returns";
import type { CommandDb } from "@/lib/commands/context";
import { maturityInstructionTerms, safeFulfilledSplits } from "@/lib/maturity";
import { decryptPayoutReference } from "@/lib/security/crypto";

// Reads behind Admin → Maturity instructions, shared by the page and the MCP
// tools, and one partner read that only the tools need. The partner's own
// maturity card and standing terms are read with the functions in
// "@/lib/queries/investments" and "@/lib/queries/profile".
//
// A partner read filters on the owner explicitly: tools pass the
// service-role client, where that filter is the only line.

type Reader = Pick<CommandDb, "from">;

// ---------------------------------------------------------------------------
// Partner: the state a maturity choice would change
// ---------------------------------------------------------------------------

/**
 * The parts of the caller's recorded maturity choice that identify its
 * current revision, or null when none is recorded. Read for the tools only,
 * to bind a confirmation code to the state it was issued for; never returned
 * to the agent. (What the investment page shows of an instruction is read
 * with `getMaturityInstruction` in "@/lib/queries/investments".)
 */
export async function getMaturityChoiceRevision(
  db: Reader,
  investorId: string,
  investmentId: string,
) {
  const { data, error } = await db
    .from("maturity_instructions")
    .select(
      "id,status,choice,requested_withdrawal_ugx,payout_destination_id,target_cycle_id,target_agreement_version_id,projected_payout_ugx,projected_reinvest_ugx,revision_count,updated_at",
    )
    .eq("investment_id", investmentId)
    .eq("investor_id", investorId)
    .maybeSingle();
  if (error) throw error;
  return data ?? null;
}

// ---------------------------------------------------------------------------
// Admin → Maturity instructions
// ---------------------------------------------------------------------------

export const MATURITY_TABS = [
  "withdrawals",
  "reinvestments",
  "history",
] as const;
export type MaturityTab = (typeof MATURITY_TABS)[number];

// The columns the page shows or decides with, and the embeds it reads.
// The investment FK prevents orphans; !inner applies pending source filters.
// The filtered empty embed lets History include legacy reported-paid
// instructions even when their instruction status was never fulfilled.
const ADMIN_INSTRUCTION_SELECT =
  "id,status,choice,requested_withdrawal_ugx,amount_basis,basis_actual_return_bps,projected_payout_ugx,projected_reinvest_ugx,created_at,updated_at,revision_count,needs_resolution,proposed_actual_roi_ugx,confirmed_actual_roi_ugx,payout_destination_id,destination_verified_at,target_cycle_id,agreement_accepted,acceptance_captured_at,standing_authorization_id,acceptance_user_agent,resolution_notes,fulfilled_at,actual_roi_ugx,actual_payout_ugx,actual_reinvest_ugx,payout_reference,profiles!maturity_instructions_investor_id_fkey(legal_name,email),investments!maturity_instructions_investment_id_fkey!inner(investment_accounts(name),principal_ugx,projected_return_ugx,maturity_date,payout_basis,source_cycle:investment_cycles(name,actual_return_bps,legacy_settlement)),paid_investment:investments!maturity_instructions_investment_id_fkey(),investment_cycles!maturity_instructions_target_cycle_id_fkey(name),payout_destinations!maturity_instructions_payout_destination_id_fkey(channel,provider_label,account_name,account_last_four,account_ref_ciphertext,account_ref_iv,account_ref_auth_tag,key_version)" as const;

/**
 * One view of the maturity queue, rows `from`..`to` inclusive, with the total
 * count. Withdrawals and reinvestments are pending instructions with that
 * leg, oldest first; history is fulfilled and reported-paid ones, newest
 * first. Rows carry the encrypted payout reference: decrypt it only with
 * `revealDestination`, and never return the row itself from a tool.
 */
export async function listMaturityInstructions(
  db: Reader,
  options: { tab: MaturityTab; from: number; to: number },
) {
  const { tab } = options;
  let query = db
    .from("maturity_instructions")
    .select(ADMIN_INSTRUCTION_SELECT, { count: "exact" });
  if (tab === "history") {
    query = query
      .eq("paid_investment.payout_basis", "reported_paid")
      .or("status.eq.fulfilled,paid_investment.not.is.null");
  } else {
    query = query
      .in("status", ["requested", "processing"])
      .neq("investments.payout_basis", "reported_paid")
      .gt(
        tab === "withdrawals"
          ? "projected_payout_ugx"
          : "projected_reinvest_ugx",
        0,
      );
  }
  const { data, count, error } = await query
    .order("created_at", { ascending: tab !== "history" })
    .order("id", { ascending: true })
    .range(options.from, options.to);
  return { items: data ?? [], count: count ?? 0, error };
}

export type MaturityInstructionRow = Awaited<
  ReturnType<typeof listMaturityInstructions>
>["items"][number];

/** One instruction, whatever its state, in the shape the queue lists. */
export async function getAdminMaturityInstruction(
  db: Reader,
  instructionId: string,
) {
  const { data, error } = await db
    .from("maturity_instructions")
    .select(ADMIN_INSTRUCTION_SELECT)
    .eq("id", instructionId)
    .maybeSingle();
  return { item: (data ?? null) as MaturityInstructionRow | null, error };
}

/**
 * Why each held instruction was held: the reason of its latest
 * `maturity_instruction.held` audit event. Asks nothing when none is held.
 */
export async function getMaturityHeldReasons(
  db: Reader,
  items: readonly { id: string; needs_resolution: boolean }[],
) {
  const heldAudits = items.some((item) => item.needs_resolution)
    ? ((
        await db
          .from("audit_events")
          .select("entity_id,metadata,created_at")
          .eq("action", "maturity_instruction.held")
          .in(
            "entity_id",
            items
              .filter((item) => item.needs_resolution)
              .map((item) => item.id),
          )
          .order("created_at", { ascending: false })
      ).data ?? [])
    : [];
  return (instructionId: string) => {
    const entry = heldAudits.find((audit) => audit.entity_id === instructionId);
    const metadata = entry?.metadata as { reason?: string } | null;
    return metadata?.reason ?? null;
  };
}

function one<T>(value: T | T[] | null | undefined): T | null | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Everything the maturity page derives from one row before it draws the
 * card: the related rows, the flags, the amounts, and which forms are
 * offered. The page and the tools both read these, so they cannot disagree.
 */
export function maturityInstructionFacts(item: MaturityInstructionRow) {
  const partner = one(item.profiles);
  const source = one(item.investments);
  const alreadyPaid = source?.payout_basis === "reported_paid";
  const target = one(item.investment_cycles);
  const destinationRow = one(item.payout_destinations);
  const instructionTerms = maturityInstructionTerms(
    item.choice,
    item.requested_withdrawal_ugx,
  );
  const sourceCycle = source ? one(source.source_cycle) : null;
  const cycleRoi =
    source && sourceCycle?.actual_return_bps != null
      ? cycleActualReturnUgx(
          source.principal_ugx,
          sourceCycle.actual_return_bps,
        )
      : null;
  const actualReturnPending =
    !alreadyPaid &&
    sourceCycle?.actual_return_bps == null &&
    !sourceCycle?.legacy_settlement;
  const awaitingConfirmation =
    item.proposed_actual_roi_ugx != null &&
    item.confirmed_actual_roi_ugx !== item.proposed_actual_roi_ugx;
  // The basis of a custom (Paka Paka) split, for recalculating it.
  const customBasis =
    item.requested_withdrawal_ugx == null
      ? undefined
      : {
          requestedWithdrawalUgx: Number(item.requested_withdrawal_ugx),
          projectedPayoutUgx: Number(item.projected_payout_ugx),
          projectedReinvestUgx: Number(item.projected_reinvest_ugx),
          projectedTotalUgx:
            Number(item.projected_payout_ugx) +
            Number(item.projected_reinvest_ugx),
        };
  // Shown once an administrator proposed revised amounts. `split` is null
  // when the stored figures cannot produce one.
  const proposal =
    !alreadyPaid && item.proposed_actual_roi_ugx != null && source
      ? {
          split: safeFulfilledSplits(
            Number(source.principal_ugx),
            Number(item.proposed_actual_roi_ugx),
            item.choice,
            customBasis,
          ),
        }
      : null;
  return {
    partner,
    source,
    alreadyPaid,
    target,
    destinationRow,
    instructionTerms,
    sourceCycle,
    cycleRoi,
    actualReturnPending,
    awaitingConfirmation,
    customBasis,
    proposal,
    // What the fulfillment form is given.
    acceptedAmounts: {
      payoutUgx: Number(item.projected_payout_ugx),
      reinvestUgx: Number(item.projected_reinvest_ugx),
      proposedRoiUgx: item.proposed_actual_roi_ugx,
      confirmedRoiUgx: item.confirmed_actual_roi_ugx,
      acceptedOnCurrentRate:
        item.amount_basis === "actual" &&
        sourceCycle?.actual_return_bps != null &&
        item.basis_actual_return_bps === sourceCycle.actual_return_bps,
    },
    actualReturn:
      cycleRoi != null && sourceCycle?.actual_return_bps != null
        ? ({
            kind: "cycle",
            actualRoiUgx: cycleRoi,
            actualReturnBps: sourceCycle.actual_return_bps,
          } as const)
        : ({ kind: "legacy" } as const),
    // Which forms the page offers for this instruction.
    canSaveDestination:
      !alreadyPaid &&
      item.status === "requested" &&
      !item.payout_destination_id &&
      Number(item.projected_payout_ugx) > 0,
    // A Dobolo that could not activate by itself waits here, flagged.
    // Fulfilment repeats every check, so an administrator may take it over.
    canBeginProcessing:
      !alreadyPaid &&
      item.status === "requested" &&
      (!item.needs_resolution || item.choice === "reinvest_all"),
    heldOnChoice:
      !alreadyPaid &&
      item.status === "requested" &&
      item.needs_resolution &&
      item.choice === "reinvest_all",
    canRecordInPersonConfirmation:
      !alreadyPaid &&
      item.status === "processing" &&
      !item.needs_resolution &&
      item.choice === "reinvest_all" &&
      item.agreement_accepted &&
      Boolean(item.acceptance_captured_at && target) &&
      item.confirmed_actual_roi_ugx == null &&
      awaitingConfirmation &&
      cycleRoi != null &&
      item.proposed_actual_roi_ugx === cycleRoi &&
      proposal?.split != null,
    canFulfill:
      !alreadyPaid &&
      item.status === "processing" &&
      !item.needs_resolution &&
      !actualReturnPending &&
      !awaitingConfirmation &&
      Boolean(source),
    canReopen:
      !alreadyPaid && item.status === "processing" && item.needs_resolution,
  };
}

export type DestinationReveal = {
  channel: string;
  provider_label: string;
  account_name: string;
  account_last_four: string | null;
  reference: string | null;
};

function toBuffer(value: string | null): Buffer | null {
  if (!value) return null;
  const hex = value.startsWith("\\x") ? value.slice(2) : value;
  return Buffer.from(hex, "hex");
}

/**
 * Authorized reveal: decrypts a saved payout destination so an administrator
 * can see where to send the money and verify it before marking a payout
 * fulfilled. `reference` is null when it cannot be decrypted.
 */
export async function revealDestination(
  destination: {
    channel: string;
    provider_label: string;
    account_name: string;
    account_last_four: string | null;
    account_ref_ciphertext: string | null;
    account_ref_iv: string | null;
    account_ref_auth_tag: string | null;
    key_version: number | null;
  } | null,
): Promise<DestinationReveal | null> {
  if (!destination) return null;
  const ciphertext = toBuffer(destination.account_ref_ciphertext);
  const iv = toBuffer(destination.account_ref_iv);
  const authTag = toBuffer(destination.account_ref_auth_tag);
  let reference: string | null = null;
  if (ciphertext && iv && authTag && destination.key_version != null) {
    try {
      reference = decryptPayoutReference({
        ciphertext,
        iv,
        authTag,
        keyVersion: destination.key_version,
      });
    } catch {
      reference = null;
    }
  }
  return {
    channel: destination.channel,
    provider_label: destination.provider_label,
    account_name: destination.account_name,
    account_last_four: destination.account_last_four,
    reference,
  };
}
