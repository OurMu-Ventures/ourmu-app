import { requireAdmin } from "@/lib/auth";
import { webContext } from "@/lib/commands/context";
import { exportReport } from "@/lib/commands/reports";
import { dataOrThrow } from "@/lib/commands/web";
import { requestId } from "@/lib/db";
import { isReportView } from "@/lib/report-metrics";
import { reportPeriod } from "@/lib/report-period";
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
  const { csv, filename } = dataOrThrow(
    await exportReport(
      webContext.admin(profile, { createAdminClient, requestId }),
      { view: query.view, period },
    ),
  );
  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "private, no-store",
    },
  });
}
