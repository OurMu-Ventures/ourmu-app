import "server-only";

import { kampalaDate } from "@/lib/actual-returns";
import type { CommandDb } from "@/lib/commands/context";

// Reads behind the administrator's overview page (Admin home), shared by the
// page and the MCP tools. Each takes the service-role client the caller
// already holds: the page after requireAdmin(), a tool from its administrator
// context.

type Reader = Pick<CommandDb, "from" | "rpc">;

/** Account closure requests still waiting for a decision, with the requester. */
export function listPendingClosureRequests(db: Pick<CommandDb, "from">) {
  return db
    .from("account_closure_requests")
    .select(
      "id,user_id,reason,requested_at,profiles!account_closure_requests_user_id_fkey(legal_name,email)",
    )
    .eq("status", "requested");
}

/** The requester's legal name from the embedded profile, however PostgREST shaped it. */
export function closureRequesterName(profiles: unknown) {
  const owner = profiles as
    | { legal_name: string }
    | { legal_name: string }[]
    | null;
  return Array.isArray(owner) ? owner[0]?.legal_name : owner?.legal_name;
}

/**
 * Everything the overview page loads. `caller` is asked only when a cycle's
 * actual-return state has to be read. `adminAal2` is the caller's two-factor
 * state: the page passes true (its layout already required it).
 */
export async function getAdminOverview(
  db: Reader,
  caller: () => { adminId: string; adminAal2: boolean },
) {
  // Cycles at or within a day of maturity without a recorded actual return.
  const [year, month, day] = kampalaDate().split("-").map(Number);
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString()
    .slice(0, 10);
  const { data: returnCandidates } = await db
    .from("investment_cycles")
    .select("id,name")
    .is("actual_return_bps", null)
    .eq("legacy_settlement", false)
    .neq("status", "draft")
    .lte("maturity_date", tomorrow);
  const returnsRequired = (
    await Promise.all(
      (returnCandidates ?? []).map(async (item) => {
        const { adminId, adminAal2 } = caller();
        const { data } = await db.rpc("preview_cycle_actual_return", {
          p_admin_id: adminId,
          p_admin_aal2: adminAal2,
          p_cycle_id: item.id,
        });
        return (data as { required?: boolean } | null)?.required ? item : null;
      }),
    )
  ).filter((item) => item !== null);
  const [
    { count: pending },
    { count: awaitingActivation },
    { count: active },
    { count: failed },
    { data: closures, error: closuresError },
    { data: cycle },
    { data: reserved },
    { data: oldestPending, error: oldestPendingError },
  ] = await Promise.all([
    db
      .from("investor_applications")
      .select("id", { count: "exact", head: true })
      .eq("status", "submitted"),
    db
      .from("investments")
      .select("id", { count: "exact", head: true })
      .eq("status", "reserved")
      .eq("is_test", false),
    db
      .from("investments")
      .select("id", { count: "exact", head: true })
      .eq("status", "active")
      .eq("is_test", false),
    db
      .from("jobs")
      .select("id", { count: "exact", head: true })
      .in("status", ["failed", "dead"]),
    listPendingClosureRequests(db),
    db
      .from("investment_cycles")
      .select("id,name,capacity_units,capacity_ugx")
      .eq("status", "open")
      .maybeSingle(),
    db
      .from("investments")
      .select("cycle_id,units,principal_ugx")
      .eq("is_test", false)
      .in("status", ["reserved", "active"]),
    db
      .from("investments")
      .select("requested_at")
      .eq("status", "reserved")
      .eq("is_test", false)
      .order("requested_at", { ascending: true })
      .limit(1)
      .maybeSingle(),
  ]);
  return {
    returnsRequired,
    pending,
    awaitingActivation,
    active,
    failed,
    closures,
    closuresError,
    cycle,
    reserved,
    oldestPending,
    oldestPendingError,
  };
}

/** The figures the overview page works out from what it loaded, at time `now`. */
export function overviewFigures(
  overview: Pick<
    Awaited<ReturnType<typeof getAdminOverview>>,
    "cycle" | "reserved" | "oldestPending"
  >,
  now: number,
) {
  const { cycle, reserved, oldestPending } = overview;
  const oldestPendingHours = oldestPending
    ? Math.max(
        0,
        Math.floor(
          (now - new Date(oldestPending.requested_at).getTime()) / 3_600_000,
        ),
      )
    : null;
  const oldestPendingAge =
    oldestPendingHours === null
      ? "None"
      : oldestPendingHours >= 24
        ? `${Math.floor(oldestPendingHours / 24)} days`
        : `${oldestPendingHours} hours`;
  const openCycleInvestments = cycle
    ? (reserved ?? []).filter((item) => item.cycle_id === cycle.id)
    : [];
  const used = openCycleInvestments.reduce(
    (sum, item) => sum + Number(item.units),
    0,
  );
  const reservedActivePrincipalUgx = (reserved ?? []).reduce(
    (sum, item) => sum + Number(item.principal_ugx),
    0,
  );
  return { oldestPendingHours, oldestPendingAge, used, reservedActivePrincipalUgx };
}
