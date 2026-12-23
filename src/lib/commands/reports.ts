import { loadReportData } from "@/lib/admin-report";
import { withChannel } from "@/lib/commands/audit";
import type { AdminCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { audit } from "@/lib/db";
import {
  reportTable,
  toCsv,
  viewRange,
  type ReportView,
} from "@/lib/report-metrics";
import { reportSince, type reportPeriod } from "@/lib/report-period";

// The command behind Admin → Reports → Download CSV
// (src/app/(admin)/admin/(console)/reports/export/route.ts).

export type ReportExportInput = {
  view: ReportView;
  /** A valid period from `reportPeriod()` (its `invalid` is false). */
  period: Pick<
    ReturnType<typeof reportPeriod>,
    "from" | "to" | "today" | "previousFrom"
  >;
  /**
   * Refuse, before anything is recorded, when the file would be longer than
   * this. The browser download has no limit; an agent's answer does.
   */
  maxCsvChars?: number;
};

export type ReportExport = {
  view: ReportView;
  from: string;
  to: string;
  rows: number;
  filename: string;
  csv: string;
};

/**
 * The records behind one report figure as CSV. Each export leaves the portal,
 * so it is written to the audit log as `report.exported`.
 */
export async function exportReport(
  ctx: AdminCtx,
  input: ReportExportInput,
): Promise<CommandResult<ReportExport>> {
  const { view, period } = input;
  const range = viewRange(view, period);
  const table = reportTable(
    await loadReportData(ctx.db, reportSince(period)),
    view,
    period.from,
    period.to,
    period.today,
  );
  const csv = toCsv(table);
  if (input.maxCsvChars !== undefined && csv.length > input.maxCsvChars)
    return fail(
      "report_too_large",
      `This export has ${table.rows.length} rows and is too large to return here. Nothing was recorded. Choose a shorter period, or read the rows in pages with admin_report_details_list.`,
    );
  await audit(
    withChannel(ctx, {
      actorId: ctx.userId,
      action: "report.exported",
      entityType: "report",
      requestId: ctx.newRequestId(),
      metadata: {
        view,
        from: range.from,
        to: range.to,
        rows: table.rows.length,
      },
    }),
  );
  return ok("Report exported. The download was recorded in the audit log.", {
    view,
    from: range.from,
    to: range.to,
    rows: table.rows.length,
    filename: `ourmu-${view}-${range.from}-to-${range.to}.csv`,
    csv,
  });
}
