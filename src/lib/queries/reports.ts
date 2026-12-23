import "server-only";

import { loadReportData } from "@/lib/admin-report";
import type { CommandDb } from "@/lib/commands/context";
import {
  monthlyTrend,
  periodMetrics,
  type ReportData,
} from "@/lib/report-metrics";
import { reportSince, type reportPeriod } from "@/lib/report-period";

// The figures behind Admin → Reports, shared by the page and the MCP tools.

type Period = ReturnType<typeof reportPeriod>;

/** Every record a report for this period draws on. */
export function loadReportFor(db: CommandDb, period: Period) {
  return loadReportData(db, reportSince(period));
}

/**
 * The period's figures, the comparison period's, and the 12-month trend, with
 * what the page says about how far back cash records go.
 */
export function reportFigures(data: ReportData, period: Period) {
  const now = periodMetrics(data, period.from, period.to);
  const before = periodMetrics(data, period.previousFrom, period.previousTo);
  const trend = monthlyTrend(data, 12, period.today);
  // Cash is only in the portal from its first recorded movement. A period
  // that starts earlier leaves that cash out, and a comparison that starts
  // earlier would set a full period against a part of one.
  const cashRecordsMissing =
    !data.cashRecordsFrom || period.from < data.cashRecordsFrom;
  const cashComparable =
    !!data.cashRecordsFrom && period.previousFrom >= data.cashRecordsFrom;
  const cashBefore = cashComparable ? before : null;
  return { now, before, trend, cashRecordsMissing, cashComparable, cashBefore };
}
