import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import type { Database } from "@/lib/database.types";

// Reads behind Admin → Cycles, shared by the page and the MCP tools.

type Reader = Pick<CommandDb, "from" | "rpc">;
type CycleStatus = Database["public"]["Enums"]["cycle_status"];

/** The columns the cycles page shows or hands to its forms. */
const CYCLE_COLUMNS =
  "id,name,status,record_origin,opens_at,closes_at,maturity_date,capacity_ugx,capacity_units,projected_return_bps,actual_return_bps,actual_return_late_entry,actual_return_recorded_at,actual_return_recorded_by";

/** public.preview_cycle_actual_return's answer for a cycle with no rate proposed. */
export type ActualReturnState = {
  actual_return_bps: number | null;
  late_entry: boolean;
  locked: boolean;
  can_record: boolean;
  blocked_reason: string | null;
  required: boolean;
  investment_count: number;
  principal_ugx: number;
  projected_profit_ugx: number;
  actual_profit_ugx: number | null;
  total_value_ugx: number | null;
  difference_from_projection_ugx: number | null;
};

/** Where a cycle's actual return stands, in the page's words. */
export function recordingStatus(
  state: ActualReturnState,
  lateEntry: boolean,
): string {
  if (state.blocked_reason === "legacy_settlement")
    return "Legacy per-investment settlement — this cycle cannot adopt a cycle-wide rate";
  if (state.blocked_reason === "settled")
    return state.actual_return_bps == null
      ? "Settlement started without a cycle rate"
      : "Locked — settlement has started";
  if (state.actual_return_bps == null)
    return state.locked
      ? "Missing after maturity — one late entry allowed; settlement is blocked"
      : "Not recorded";
  if (state.locked)
    return lateEntry ? "Locked — entered after maturity" : "Locked at maturity";
  return "Published — revisable until maturity";
}

/** The one step a cycle can take next, with the button's label. */
export const NEXT_CYCLE_STATUS = {
  draft: ["open", "Open"],
  open: ["closed", "Close"],
  closed: ["matured", "Mature"],
} as const;

/**
 * Cycles newest first, each funded (non-draft) one with its actual-return
 * state and the name of whoever recorded it. The page loads them all; a tool
 * narrows by `status` or `cycleId` and pages with `range` (inclusive).
 * `adminAal2` is the caller's two-factor state: the page passes true (its
 * layout already required it).
 */
export async function getCycles(
  db: Reader,
  caller: { adminId: string; adminAal2: boolean },
  options: {
    status?: CycleStatus;
    cycleId?: string;
    range?: { from: number; to: number };
  } = {},
) {
  let query = db.from("investment_cycles").select(CYCLE_COLUMNS);
  if (options.status) query = query.eq("status", options.status);
  if (options.cycleId) query = query.eq("id", options.cycleId);
  query = query
    .order("opens_at", { ascending: false })
    .order("id", { ascending: true });
  if (options.range) query = query.range(options.range.from, options.range.to);
  const { data: cycles, error: cyclesError } = await query;
  const funded = (cycles ?? []).filter((item) => item.status !== "draft");
  const states = new Map<string, ActualReturnState>(
    await Promise.all(
      funded.map(async (item) => {
        const { data } = await db.rpc("preview_cycle_actual_return", {
          p_admin_id: caller.adminId,
          p_admin_aal2: caller.adminAal2,
          p_cycle_id: item.id,
        });
        return [item.id, data as unknown as ActualReturnState] as const;
      }),
    ),
  );
  const recorderIds = [
    ...new Set(
      funded
        .map((item) => item.actual_return_recorded_by)
        .filter((id): id is string => Boolean(id)),
    ),
  ];
  const { data: recorders } = recorderIds.length
    ? await db.from("profiles").select("id,legal_name").in("id", recorderIds)
    : { data: [] };
  const recorderName = (id: string | null) =>
    recorders?.find((row) => row.id === id)?.legal_name ?? "an administrator";
  return { cycles, cyclesError, funded, states, recorderName };
}
