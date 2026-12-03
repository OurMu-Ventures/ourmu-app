import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { loadReportData } from "@/lib/admin-report";
import { requireAdmin } from "@/lib/auth";
import { count, date, percent, ugx } from "@/lib/format";
import { isReportView, REPORT_VIEWS, reportTable } from "@/lib/report-metrics";
import { reportPeriod, reportSince } from "@/lib/report-period";
import { createAdminClient } from "@/lib/supabase/admin";

export async function generateMetadata({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<Metadata> {
  const { view } = await searchParams;
  // A fixed report label only; never record data in the tab title.
  return { title: isReportView(view) ? REPORT_VIEWS[view] : "Report details" };
}

// The records behind one report figure.
export default async function ReportDetailsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdmin();
  const query = await searchParams;
  const period = reportPeriod(query);
  if (!isReportView(query.view) || period.invalid) notFound();
  const view = query.view;
  const range = `from=${period.from}&to=${period.to}`;
  const table = reportTable(
    await loadReportData(createAdminClient(), reportSince(period)),
    view,
    period.from,
    period.to,
    period.today,
  );
  return (
    <>
      <p className="back-link">
        <Link className="text-link" href={`/admin/reports?${range}`}>
          ← Back to the report
        </Link>
      </p>
      <p className="eyebrow">Reporting</p>
      <h1 className="page-title">{REPORT_VIEWS[view]}</h1>
      <p className="muted">
        {view === "trend"
          ? "The last 12 months"
          : `${date(period.from)} – ${date(period.to)}`}{" "}
        · Kampala time · {count(table.rows.length)}{" "}
        {table.rows.length === 1 ? "record" : "records"}
      </p>
      <p className="report-presets">
        <a href={`/admin/reports/export?view=${view}&${range}`}>Download CSV</a>
      </p>
      {table.rows.length ? (
        <div className="report-table">
          <table>
            <thead>
              <tr>
                {table.columns.map((column) => (
                  <th
                    scope="col"
                    key={column.label}
                    className={column.kind === "text" ? "text" : undefined}
                  >
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row, r) => (
                <tr key={r}>
                  {row.cells.map((value, i) => {
                    const { kind } = table.columns[i];
                    const text =
                      value === null
                        ? "—"
                        : typeof value === "string"
                          ? kind === "day"
                            ? date(value)
                            : value
                          : kind === "ugx"
                            ? ugx(value)
                            : kind === "percent"
                              ? percent(value)
                              : count(value);
                    return (
                      <td
                        key={i}
                        className={kind === "text" ? "text" : undefined}
                      >
                        {i === 0 && row.href ? (
                          <Link href={row.href}>{text}</Link>
                        ) : (
                          text
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted">No records for this period.</p>
      )}
    </>
  );
}
