import "server-only";
import { fetchAllRows } from "@/lib/partners";
import { buildReportData } from "@/lib/report-metrics";
import { dateBounds } from "@/lib/report-period";
import type { createAdminClient } from "@/lib/supabase/admin";

// Well above the portal's size. Beyond it the report fails instead of
// showing partial totals.
const REPORT_MAX_ROWS = 200_000;

// Loads every record the period report draws on, once. Each figure, its
// comparison period and the monthly trend are then computed from the same
// rows, so they always agree with each other. Test and archived records are
// left out here; unaccepted imports are dropped in buildReportData.
// Placements, receipts and settlements need their whole history (a
// partner's first placement, active principal at a date); applications
// are only needed from `since`, the earliest day the page shows.
export async function loadReportData(
  admin: ReturnType<typeof createAdminClient>,
  since: string,
) {
  const limit = { maxRows: REPORT_MAX_ROWS };
  const [
    investments,
    identities,
    profiles,
    closures,
    receipts,
    settlements,
    offline,
    applications,
  ] = await Promise.all([
    fetchAllRows(
      (first, last) =>
        admin
          .from("investments")
          .select(
            "id,cycle_id,investor_id,legacy_partner_id,principal_ugx,activated_at,requested_at,matured_at,maturity_date,status,record_origin,investment_cycles(name),import_batches(status)",
            { count: "exact" },
          )
          .eq("is_test", false)
          .is("administratively_archived_at", null)
          .in("status", ["active", "matured"])
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("legacy_partner_identities")
          .select("id,profile_id,canonical_name,import_batches(status)", {
            count: "exact",
          })
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("profiles")
          .select(
            "id,legal_name,created_at,updated_at,access_status,import_batch_id,import_batches!profiles_import_batch_id_fkey(status)",
            { count: "exact" },
          )
          .eq("role", "investor")
          .eq("is_test", false)
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("account_closure_requests")
          .select("id,user_id,resolved_at", { count: "exact" })
          .eq("status", "resolved")
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("bank_receipts")
          .select(
            "id,investment_id,bank_reference,received_amount_ugx,received_date,investments!inner(is_test,administratively_archived_at)",
            { count: "exact" },
          )
          .eq("investments.is_test", false)
          .is("investments.administratively_archived_at", null)
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("maturity_instructions")
          .select(
            "id,investor_id,choice,actual_payout_ugx,actual_reinvest_ugx,fulfilled_at,investments!maturity_instructions_investment_id_fkey!inner(is_test,administratively_archived_at)",
            { count: "exact" },
          )
          .eq("investments.is_test", false)
          .is("investments.administratively_archived_at", null)
          .eq("status", "fulfilled")
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("offline_reinvestment_authorizations")
          .select(
            "id,legacy_partner_id,amount_ugx,fulfilled_at,investments!offline_reinvestment_authorizations_investment_id_fkey!inner(is_test,administratively_archived_at)",
            { count: "exact" },
          )
          .eq("investments.is_test", false)
          .is("investments.administratively_archived_at", null)
          .eq("status", "fulfilled")
          .order("id")
          .range(first, last),
      limit,
    ),
    fetchAllRows(
      (first, last) =>
        admin
          .from("investor_applications")
          .select("id,legal_name,status,created_at", { count: "exact" })
          .gte("created_at", dateBounds(since, since).start)
          .order("id")
          .range(first, last),
      limit,
    ),
  ]);
  return buildReportData({
    investments,
    identities,
    profiles,
    closures,
    receipts,
    settlements,
    offline,
    applications,
  });
}
