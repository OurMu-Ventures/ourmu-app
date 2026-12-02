import { loadReportData } from "@/lib/admin-report";
import { requireAdmin } from "@/lib/auth";
import { audit, requestId } from "@/lib/db";
import {
  isReportView,
  reportTable,
  toCsv,
  viewRange,
} from "@/lib/report-metrics";
import { reportPeriod, reportSince } from "@/lib/report-period";
import { createAdminClient } from "@/lib/supabase/admin";

// CSV of the records behind one report figure. Layouts do not guard route
// handlers, so the admin and two-factor check happens here. Each download
// leaves the portal, so it is written to the audit log.
export async function GET(request: Request) {
  const profile = await requireAdmin();
  const query = Object.fromEntries(new URL(request.url).searchParams);
  const period = reportPeriod(query);
  if (!isReportView(query.view) || period.invalid)
    return new Response("Unknown report or period.", { status: 400 });
  const range = viewRange(query.view, period);
  const table = reportTable(
    await loadReportData(createAdminClient(), reportSince(period)),
    query.view,
    period.from,
    period.to,
    period.today,
  );
  await audit({
    actorId: profile.id,
    action: "report.exported",
    entityType: "report",
    requestId: requestId(),
    metadata: {
      view: query.view,
      from: range.from,
      to: range.to,
      rows: table.rows.length,
    },
  });
  return new Response(toCsv(table), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="ourmu-${query.view}-${range.from}-to-${range.to}.csv"`,
      "Cache-Control": "private, no-store",
    },
  });
}
