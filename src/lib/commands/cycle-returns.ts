import { revalidatePath } from "next/cache";

import { parsePercentToBps } from "@/lib/actual-returns";
import type { AdminCtx } from "@/lib/commands/context";
import type {
  CycleReturnPreview,
  CycleReturnPreviewInput,
  CycleReturnRecordInput,
} from "@/lib/commands/cycle-returns.input";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { publicError } from "@/lib/db";

export {
  cycleReturnPreviewInput,
  cycleReturnRecordInput,
} from "@/lib/commands/cycle-returns.input";

// Commands behind src/actions/cycle-returns.ts.

type CycleReturnSnapshot = {
  actual_return_bps: number | null;
  actual_return_revision: number;
  investment_count: number;
  test_investment_count: number;
  principal_ugx: number;
  projected_profit_ugx: number;
  actual_profit_ugx: number | null;
  total_value_ugx: number | null;
  difference_from_projection_ugx: number | null;
  late_entry: boolean;
  can_record: boolean;
  blocked_reason: string | null;
};

const TWO_FACTOR_REQUIRED =
  "Complete administrator two-factor authentication first.";
export const INVALID_PERCENT =
  "Enter a return between 0% and 1,000% with up to two decimal places.";
const BLOCKED: Record<string, string> = {
  draft: "Draft cycles have no funded investments to apply a return to.",
  legacy_settlement:
    "Settlement already started on this cycle under the per-investment workflow, so it cannot adopt a cycle-wide return.",
  settled:
    "An investment in this cycle has already been settled, so its actual return can no longer be recorded.",
  locked: "The actual return is locked at maturity and can no longer be revised.",
};

/**
 * What recording this rate would change. Reads only. The `requestId` it hands
 * out is the one the save must carry, so a repeated save is recognised.
 */
export async function previewCycleActualReturn(
  ctx: AdminCtx,
  input: CycleReturnPreviewInput,
): Promise<CommandResult<CycleReturnPreview>> {
  const adminAal2 = await ctx.mfa();
  if (!adminAal2) return fail("two_factor_required", TWO_FACTOR_REQUIRED);
  const bps = parsePercentToBps(input.actualReturnPercent);
  if (bps === null) return fail("invalid_percent", INVALID_PERCENT);
  const { data, error } = await ctx.db.rpc("preview_cycle_actual_return", {
    p_admin_id: ctx.userId,
    p_admin_aal2: adminAal2,
    p_cycle_id: input.cycleId,
    p_actual_return_bps: bps,
  });
  if (error || !data)
    return fail(
      "cycle_return_preview_failed",
      publicError(error, "The preview could not be prepared."),
    );
  const snapshot = data as unknown as CycleReturnSnapshot;
  if (!snapshot.can_record)
    return fail(
      "cycle_return_blocked",
      BLOCKED[snapshot.blocked_reason ?? ""] ??
        "The actual return cannot be recorded for this cycle.",
    );
  return ok("Review the affected totals, then confirm to save.", {
    cycleId: input.cycleId,
    actualReturnBps: bps,
    previousActualReturnBps: snapshot.actual_return_bps,
    revision: snapshot.actual_return_revision,
    investmentCount: Number(snapshot.investment_count),
    testInvestmentCount: Number(snapshot.test_investment_count),
    principalUgx: Number(snapshot.principal_ugx),
    projectedProfitUgx: Number(snapshot.projected_profit_ugx),
    actualProfitUgx: Number(snapshot.actual_profit_ugx ?? 0),
    totalValueUgx: Number(snapshot.total_value_ugx ?? 0),
    differenceUgx: Number(snapshot.difference_from_projection_ugx ?? 0),
    lateEntry: snapshot.late_entry,
    requestId: ctx.newRequestId(),
  });
}

/**
 * Saves the cycle's actual return. `input.requestId` comes from the preview:
 * the database function writes its audit row under it and treats a repeat as
 * the same save. The agent tool records that id against its call
 * (`call.linkRequestId`), which is how the audit row is attributed to it.
 */
export async function recordCycleActualReturn(
  ctx: AdminCtx,
  input: CycleReturnRecordInput,
): Promise<
  CommandResult<{
    requestId: string;
    unchanged: boolean;
    /**
     * Set when `requestId` had already saved a return for this cycle: the
     * rate that earlier save recorded. Nothing was applied by this call.
     */
    replayedActualReturnBps: number | null;
  }>
> {
  const adminAal2 = await ctx.mfa();
  if (!adminAal2) return fail("two_factor_required", TWO_FACTOR_REQUIRED);
  const { data, error } = await ctx.db.rpc("record_cycle_actual_return", {
    p_admin_id: ctx.userId,
    p_admin_aal2: adminAal2,
    p_cycle_id: input.cycleId,
    p_actual_return_bps: input.actualReturnBps,
    p_expected_revision: input.expectedRevision,
    p_expected_investment_count: input.expectedInvestmentCount,
    p_expected_principal_ugx: Number(input.expectedPrincipalUgx),
    p_confirmed: true,
    p_request_id: input.requestId,
  });
  if (error)
    return fail(
      "cycle_return_not_saved",
      publicError(
        error,
        "The actual return could not be saved. No changes were made.",
      ),
    );
  revalidatePath("/admin/cycles");
  revalidatePath("/admin/maturities");
  revalidatePath("/admin");
  revalidatePath("/dashboard");
  revalidatePath("/investments", "layout");
  const outcome =
    data && typeof data === "object" && !Array.isArray(data) ? data : {};
  return ok(
    "Actual return saved. Partners see it now; payouts still follow the scheduled payout date.",
    {
      requestId: input.requestId,
      unchanged: outcome.unchanged === true,
      replayedActualReturnBps:
        outcome.replayed === true &&
        typeof outcome.actual_return_bps === "number"
          ? outcome.actual_return_bps
          : null,
    },
  );
}
