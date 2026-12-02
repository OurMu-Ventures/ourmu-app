import "server-only";
import { fetchAllRows } from "@/lib/partners";
import { dateBounds } from "@/lib/report-period";
import type { createAdminClient } from "@/lib/supabase/admin";

export async function loadPeriodReport(
  admin: ReturnType<typeof createAdminClient>,
  from: string,
  to: string,
) {
  const { start, end } = dateBounds(from, to);
  const [applications, placements] = await Promise.all([
    admin
      .from("investor_applications")
      .select("id", { count: "exact", head: true })
      .gte("created_at", start)
      .lt("created_at", end),
    fetchAllRows((first, last) =>
      admin
        .from("investments")
        .select(
          "id,cycle_id,principal_ugx,investment_cycles(name),record_origin,import_batches(status)",
          { count: "exact" },
        )
        .eq("is_test", false)
        .is("administratively_archived_at", null)
        .gte("activated_at", start)
        .lt("activated_at", end)
        .order("id")
        .range(first, last),
    ),
  ]);
  if (applications.error || applications.count === null)
    throw new Error("Application count unavailable");
  const cycles = new Map<
    string,
    { name: string; count: number; principal: number }
  >();
  let principal = 0;
  let count = 0;
  for (const row of placements) {
    if (
      row.record_origin === "legacy_import" &&
      row.import_batches?.status !== "accepted"
    )
      continue;
    const cycle = cycles.get(row.cycle_id) ?? {
      name: row.investment_cycles?.name ?? "Unnamed cycle",
      count: 0,
      principal: 0,
    };
    cycle.count++;
    cycle.principal += row.principal_ugx;
    cycles.set(row.cycle_id, cycle);
    principal += row.principal_ugx;
    count++;
  }
  return {
    count,
    principal,
    applications: applications.count,
    cycles: [...cycles.entries()].sort(
      (a, b) => b[1].principal - a[1].principal,
    ),
  };
}

export async function loadPeriodImpact(
  admin: ReturnType<typeof createAdminClient>,
  from: string,
  to: string,
) {
  const { start, end } = dateBounds(from, to);
  const [partners, investments, receipts, settlements, offline] =
    await Promise.all([
      fetchAllRows((first, last) =>
        admin
          .from("profiles")
          .select("id,created_at", { count: "exact" })
          .eq("role", "investor")
          .eq("is_test", false)
          .lt("created_at", end)
          .order("id")
          .range(first, last),
      ),
      fetchAllRows((first, last) =>
        admin
          .from("investments")
          .select(
            "id,investor_id,activated_at,matured_at,maturity_date,cancelled_at,status,record_origin,import_batches(status)",
            { count: "exact" },
          )
          .eq("is_test", false)
          .is("administratively_archived_at", null)
          .lt("activated_at", end)
          .or(
            `matured_at.is.null,matured_at.gte.${new Date(start).toISOString()}`,
          )
          .or(
            `cancelled_at.is.null,cancelled_at.gte.${new Date(start).toISOString()}`,
          )
          .order("id")
          .range(first, last),
      ),
      fetchAllRows((first, last) =>
        admin
          .from("bank_receipts")
          .select(
            "id,received_amount_ugx,investments!inner(is_test,administratively_archived_at)",
            { count: "exact" },
          )
          .eq("investments.is_test", false)
          .is("investments.administratively_archived_at", null)
          .gte("received_date", from)
          .lte("received_date", to)
          .order("id")
          .range(first, last),
      ),
      fetchAllRows((first, last) =>
        admin
          .from("maturity_instructions")
          .select(
            "id,actual_payout_ugx,actual_reinvest_ugx,investments!maturity_instructions_investment_id_fkey!inner(is_test,administratively_archived_at)",
            { count: "exact" },
          )
          .eq("investments.is_test", false)
          .is("investments.administratively_archived_at", null)
          .eq("status", "fulfilled")
          .gte("fulfilled_at", start)
          .lt("fulfilled_at", end)
          .order("id")
          .range(first, last),
      ),
      fetchAllRows((first, last) =>
        admin
          .from("offline_reinvestment_authorizations")
          .select("id,amount_ugx", { count: "exact" })
          .eq("status", "fulfilled")
          .gte("fulfilled_at", start)
          .lt("fulfilled_at", end)
          .order("id")
          .range(first, last),
      ),
    ]);

  const startTime = Date.parse(start);
  const cutoff = Date.parse(end);
  const activeOwners = new Set<string>();
  let activeInvestments = 0;
  for (const row of investments) {
    if (
      row.record_origin === "legacy_import" &&
      row.import_batches?.status !== "accepted"
    )
      continue;
    if (
      (row.status === "cancelled" ||
        row.status === "expired" ||
        row.status === "rejected") &&
      !row.cancelled_at
    )
      continue;
    const maturedAt =
      row.matured_at ??
      (row.status === "matured" ? row.maturity_date + "T00:00:00+03:00" : null);
    const endedAt = Math.min(
      maturedAt ? Date.parse(maturedAt) : Infinity,
      row.cancelled_at ? Date.parse(row.cancelled_at) : Infinity,
    );
    if (endedAt <= startTime) continue;
    activeInvestments++;
    if (endedAt >= cutoff && row.investor_id) activeOwners.add(row.investor_id);
  }
  const activePartners = partners.filter((partner) =>
    activeOwners.has(partner.id),
  ).length;
  return {
    newCash: receipts.reduce((sum, row) => sum + row.received_amount_ugx, 0),
    withdrawn: settlements.reduce(
      (sum, row) => sum + (row.actual_payout_ugx ?? 0),
      0,
    ),
    reinvested:
      settlements.reduce(
        (sum, row) => sum + (row.actual_reinvest_ugx ?? 0),
        0,
      ) + offline.reduce((sum, row) => sum + row.amount_ugx, 0),
    newPartners: partners.filter(
      (row) => Date.parse(row.created_at) >= Date.parse(start),
    ).length,
    activePartners,
    inactivePartners: partners.length - activePartners,
    activeInvestments,
  };
}
