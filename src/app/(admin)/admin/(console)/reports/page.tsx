import type { Metadata } from "next";
import Link from "next/link";
import { loadReportData } from "@/lib/admin-report";
import { requireAdmin } from "@/lib/auth";
import { date, monthYear, percent, ugx } from "@/lib/format";
import {
  change,
  monthlyTrend,
  periodMetrics,
  TREND_COLUMNS,
  type ReportView,
} from "@/lib/report-metrics";
import { reportPeriod, reportSince } from "@/lib/report-period";
import { createAdminClient } from "@/lib/supabase/admin";

const count = (value: number) => value.toLocaleString("en-UG");

// One headline figure, linked to the records behind it, with the comparison
// period's figure and the change between the two.
function Metric({
  label,
  href,
  value,
  previous,
  format,
}: {
  label: string;
  href?: string;
  value: number;
  previous?: number;
  format: (value: number) => string;
}) {
  const delta = previous === undefined ? null : change(value, previous);
  return (
    <div>
      <dt>{href ? <Link href={href}>{label}</Link> : label}</dt>
      <dd>{format(value)}</dd>
      {previous !== undefined && (
        <small>
          Previous period · {format(previous)}
          {delta !== null && ` (${percent(delta, true)})`}
        </small>
      )}
    </div>
  );
}

export const metadata: Metadata = { title: "Investment activity report" };

export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireAdmin();
  const period = reportPeriod(await searchParams);
  const data = period.invalid
    ? null
    : await loadReportData(createAdminClient(), reportSince(period));
  const range = `from=${period.from}&to=${period.to}`;
  const details = (view: ReportView) =>
    `/admin/reports/details?view=${view}&${range}`;
  return (
    <>
      <p className="eyebrow">Reporting</p>
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>
        Investment activity report
      </h1>
      <section className="period-report" aria-label="Period report">
        <nav className="report-presets" aria-label="Reporting periods">
          {period.presets.map(({ label, from, to }) => (
            <Link
              key={label}
              href={`/admin/reports?from=${from}&to=${to}`}
              aria-current={
                !period.invalid && period.from === from && period.to === to
                  ? "true"
                  : undefined
              }
            >
              {label}
            </Link>
          ))}
        </nav>
        <form
          key={period.from + period.to}
          action="/admin/reports"
          method="get"
          className="report-dates"
        >
          <label>
            From
            <input
              type="date"
              name="from"
              required
              max={period.today}
              defaultValue={period.from}
            />
          </label>
          <label>
            Through
            <input
              type="date"
              name="to"
              required
              max={period.today}
              defaultValue={period.to}
            />
          </label>
          <button className="button">Apply dates</button>
        </form>
        {data ? (
          <Report data={data} period={period} details={details} range={range} />
        ) : (
          <p className="notice" role="alert">
            Choose a valid start and end date through today in Kampala.
          </p>
        )}
      </section>
    </>
  );
}

function Report({
  data,
  period,
  details,
  range,
}: {
  data: Awaited<ReturnType<typeof loadReportData>>;
  period: ReturnType<typeof reportPeriod>;
  details: (view: ReportView) => string;
  range: string;
}) {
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
  return (
    <>
      <div className="report-summary">
        <p className="eyebrow">Period snapshot · Kampala time</p>
        <h2>
          {date(period.from)} – {date(period.to)}
        </h2>
        <p className="muted">
          Compared with {date(period.previousFrom)} – {date(period.previousTo)}.
          Select a figure’s name to see the records behind it.
        </p>
        <dl className="report-metrics">
          <Metric
            label="Principal activated"
            href={details("activations")}
            value={now.principal}
            previous={before.principal}
            format={ugx}
          />
          <Metric
            label="Placements activated"
            href={details("activations")}
            value={now.count}
            previous={before.count}
            format={count}
          />
          <Metric
            label="Applications received"
            href={details("applications")}
            value={now.applications}
            previous={before.applications}
            format={count}
          />
        </dl>
      </div>

      <div className="report-summary">
        <h3>Where the principal came from</h3>
        <dl className="report-metrics">
          <Metric
            label="First-time partners"
            href={details("activations")}
            value={now.origin.firstTime}
            previous={before.origin.firstTime}
            format={ugx}
          />
          <Metric
            label="Existing partners adding money"
            href={details("activations")}
            value={now.origin.existing}
            previous={before.origin.existing}
            format={ugx}
          />
          <Metric
            label="Reinvested at maturity"
            href={details("activations")}
            value={now.origin.reinvested}
            previous={before.origin.reinvested}
            format={ugx}
          />
          {now.medianPlacement !== null && (
            <Metric
              label="Median placement"
              href={details("activations")}
              value={now.medianPlacement}
              previous={before.medianPlacement ?? undefined}
              format={ugx}
            />
          )}
        </dl>
        <p className="muted">
          The three sources add up to the principal activated. Placements are
          counted on their activation date; imported records, which have none,
          are counted on their recorded start date and by the partner’s history.
          {now.importedPrincipal > 0 &&
            ` Imported records make up ${ugx(now.importedPrincipal)} of this period.`}{" "}
          Test, archived and unaccepted import records are left out.
        </p>
      </div>

      <div className="report-summary">
        <h3>Activations by investment cycle</h3>
        {now.count ? (
          <div className="report-table">
            <table>
              <thead>
                <tr>
                  <th scope="col">Cycle</th>
                  <th scope="col">Placements</th>
                  <th scope="col">Principal activated</th>
                </tr>
              </thead>
              <tbody>
                {now.cycles.map((cycle) => (
                  <tr key={cycle.id}>
                    <th scope="row">{cycle.name}</th>
                    <td>{count(cycle.count)}</td>
                    <td>{ugx(cycle.principal)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">
            No placements were activated during this period.
          </p>
        )}
      </div>

      <div className="report-summary">
        <h3>Cash activity</h3>
        <dl className="report-metrics">
          <Metric
            label="New cash invested"
            href={details("cash-received")}
            value={now.newCash}
            previous={cashBefore?.newCash}
            format={ugx}
          />
          <Metric
            label="Cash withdrawn"
            href={details("settlements")}
            value={now.withdrawn}
            previous={cashBefore?.withdrawn}
            format={ugx}
          />
          <Metric
            label="Cash reinvested"
            href={details("settlements")}
            value={now.reinvested}
            previous={cashBefore?.reinvested}
            format={ugx}
          />
        </dl>
        <p className="muted">
          New cash is counted on the date the bank received it. Withdrawals and
          reinvestments are counted on the date they were settled.
        </p>
        {(now.receivedActivatedElsewhere > 0 ||
          now.activatedReceivedElsewhere > 0) && (
          <p className="muted">
            Receipt and activation dates differ for some of this cash:{" "}
            {ugx(now.receivedActivatedElsewhere)} received in this period was
            activated outside it, and {ugx(now.activatedReceivedElsewhere)}{" "}
            activated in this period was received outside it.
          </p>
        )}
        {cashRecordsMissing ? (
          <p className="notice">
            {data.cashRecordsFrom
              ? `Cash records begin on ${date(data.cashRecordsFrom)}. Earlier cash movements are not in the portal, so these totals leave them out.`
              : "No cash movements have been recorded in the portal yet."}
          </p>
        ) : (
          !cashComparable && (
            <p className="muted">
              Cash records begin on {date(data.cashRecordsFrom!)}, during the
              comparison period, so cash figures and retention are shown without
              a comparison.
            </p>
          )
        )}
      </div>

      <div className="report-summary">
        <h3>Retention at maturity</h3>
        {now.retention === null ? (
          <p className="muted">
            No maturities were settled during this period.
          </p>
        ) : (
          <>
            <dl className="report-metrics">
              <Metric
                label="Share of settled value reinvested"
                href={details("settlements")}
                value={now.retention}
                format={percent}
              />
              <div>
                <dt>Previous period</dt>
                <dd>
                  {cashBefore?.retention == null
                    ? "—"
                    : percent(cashBefore.retention)}
                </dd>
              </div>
            </dl>
            <div className="report-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Partner’s choice</th>
                    <th scope="col">Settlements</th>
                    <th scope="col">Paid out</th>
                    <th scope="col">Reinvested</th>
                    <th scope="col">Share reinvested</th>
                  </tr>
                </thead>
                <tbody>
                  {now.choices.map((choice) => (
                    <tr key={choice.kind}>
                      <th scope="row">{choice.label}</th>
                      <td>{count(choice.count)}</td>
                      <td>{ugx(choice.payout)}</td>
                      <td>{ugx(choice.reinvest)}</td>
                      <td>
                        {choice.payout + choice.reinvest
                          ? percent(
                              choice.reinvest /
                                (choice.payout + choice.reinvest),
                            )
                          : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <p className="muted">
          Settled value is the principal and return of maturities settled in the
          period. The share reinvested is how much of it stayed invested.
        </p>
      </div>

      <div className="report-summary">
        <h3>Partners and active investments</h3>
        <dl className="report-metrics">
          <Metric
            label="New partners"
            href={details("new-partners")}
            value={now.newPartners}
            previous={before.newPartners}
            format={count}
          />
          <Metric
            label="Partners with active investments"
            href={details("partners")}
            value={now.activePartners}
            previous={before.activePartners}
            format={count}
          />
          <Metric
            label="Partners without active investments"
            href={details("partners")}
            value={now.inactivePartners}
            previous={before.inactivePartners}
            format={count}
          />
          <Metric
            label="Investments active during the period"
            href={details("active-investments")}
            value={now.activeInvestments}
            previous={before.activeInvestments}
            format={count}
          />
          <Metric
            label="Active principal at period end"
            href={details("partners")}
            value={now.activePrincipal}
            previous={before.activePrincipal}
            format={ugx}
          />
        </dl>
        <p className="muted">
          A new partner is one whose first placement started in the period.
          Partner status and active principal are measured at period end and
          include imported partners who have no portal account yet. Closed
          accounts are not counted.
        </p>
        {now.topShare !== null && (
          <>
            <h4>Largest partners by active principal</h4>
            <p>
              The{" "}
              {now.topPartners.length === 1
                ? "largest partner holds"
                : `${now.topPartners.length} largest partners hold`}{" "}
              <strong>{percent(now.topShare)}</strong> of active principal at
              period end.
            </p>
            <div className="report-table">
              <table>
                <thead>
                  <tr>
                    <th scope="col">Partner</th>
                    <th scope="col">Active principal</th>
                    <th scope="col">Share</th>
                  </tr>
                </thead>
                <tbody>
                  {now.topPartners.map((partner) => (
                    <tr key={partner.owner}>
                      <th scope="row">
                        <Link href={`/admin/partners/${partner.owner}`}>
                          {partner.name}
                        </Link>
                      </th>
                      <td>{ugx(partner.principal)}</td>
                      <td>{percent(partner.share)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <div className="report-summary">
        <h3>Last 12 months</h3>
        <p className="muted">
          Amounts are in whole UGX. Each figure shows its change on the month
          before. Select a month to open its report.{" "}
          <a href={`/admin/reports/export?view=trend&${range}`}>
            Download as CSV
          </a>
        </p>
        <div className="report-table">
          <table>
            <thead>
              <tr>
                <th scope="col">Month</th>
                {TREND_COLUMNS.map((column) => (
                  <th scope="col" key={column.key}>
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {trend.map((month) => (
                <tr key={month.from}>
                  <th scope="row">
                    <Link
                      href={`/admin/reports?from=${month.from}&to=${month.to}`}
                    >
                      {monthYear(month.from)}
                    </Link>
                    {month.partial && <small>to date</small>}
                  </th>
                  {TREND_COLUMNS.map((column) => {
                    const value = month.metrics[column.key];
                    const delta = month.previous
                      ? change(value, month.previous[column.key])
                      : null;
                    return (
                      <td key={column.key}>
                        {count(Math.round(value))}
                        {delta !== null && (
                          <small>{percent(delta, true)}</small>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
