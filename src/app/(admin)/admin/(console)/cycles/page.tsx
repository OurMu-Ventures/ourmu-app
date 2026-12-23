import type { Metadata } from "next";
import { setCycleStatus } from "@/actions/admin";
import { CycleActualReturnForm } from "@/components/cycle-actual-return-form";
import {
  AgreementVersionForm,
  CycleEditForm,
  CycleForm,
  Tabs,
} from "@/components/forms";
import { PendingButton } from "@/components/ui/pending-button";
import { formatBpsPercent } from "@/lib/actual-returns";
import { requireAdmin } from "@/lib/auth";
import { date, dateTime, enumLabel, ugx, units } from "@/lib/format";
import {
  getCycles,
  NEXT_CYCLE_STATUS,
  recordingStatus,
} from "@/lib/queries/cycles";
import { createAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Investment cycles" };

export default async function CyclesPage() {
  const profile = await requireAdmin();
  const { cycles, cyclesError, funded, states, recorderName } = await getCycles(
    createAdminClient(),
    { adminId: profile.id, adminAal2: true },
  );
  const nextStatus = NEXT_CYCLE_STATUS;
  const required = funded.filter((item) => states.get(item.id)?.required);
  return (
    <>
      <p className="eyebrow">Terms and capacity</p>
      <h1 className="page-title">Investment cycles</h1>
      {required.length > 0 && (
        <div className="notice actual-return-required" role="alert">
          <strong>Actual return required</strong> for{" "}
          {required.map((item) => item.name).join(", ")}. Settlement and
          automatic reinvestment stay blocked until it is recorded.
        </div>
      )}
      <Tabs labels={["Create cycle", "Publish agreement"]}>
        <CycleForm />
        <AgreementVersionForm />
      </Tabs>
      {cyclesError ? (
        <p className="notice" role="alert">
          Investment cycles are unavailable.
        </p>
      ) : (
        !cycles?.length && <p className="muted">No investment cycles yet.</p>
      )}
      {(cycles ?? []).map((item) => {
        const next = nextStatus[item.status as keyof typeof nextStatus];
        const state = states.get(item.id);
        return (
          <article className="card" style={{ marginTop: "1rem" }} key={item.id}>
            <div className="page-head">
              <div>
                <h2>{item.name}</h2>
                <p className="muted">
                  {dateTime(item.opens_at)} – {dateTime(item.closes_at)} ·{" "}
                  {item.capacity_ugx === null
                    ? "Historical capacity not recorded"
                    : `${ugx(item.capacity_ugx)} · ${units(item.capacity_units ?? 0)} units`}{" "}
                  · {formatBpsPercent(item.projected_return_bps)} projected
                  {" · "}{enumLabel(item.status)}
                </p>
              </div>
              {next && (
                <form action={setCycleStatus}>
                  <input type="hidden" name="cycleId" value={item.id} />
                  <input type="hidden" name="status" value={next[0]} />
                  <PendingButton variant="secondary" pendingLabel="Working…">
                    {next[1]}
                  </PendingButton>
                </form>
              )}
            </div>
            {item.status === "draft" && item.record_origin === "portal" && (
              <details>
                <summary>Edit draft</summary>
                <CycleEditForm cycle={item} />
              </details>
            )}
            {state && (
              <section
                aria-labelledby={`actual-return-${item.id}`}
                style={{ marginTop: "1rem" }}
              >
                <h3 id={`actual-return-${item.id}`}>Actual return</h3>
                {state.required && (
                  <p className="notice actual-return-required">
                    <strong>Actual return required.</strong> Maturity is{" "}
                    {date(item.maturity_date)}.
                  </p>
                )}
                <p>
                  Maturity <strong>{date(item.maturity_date)}</strong> ·
                  projected{" "}
                  <strong>{formatBpsPercent(item.projected_return_bps)}</strong>{" "}
                  · actual{" "}
                  <strong>
                    {item.actual_return_bps == null
                      ? "not recorded"
                      : formatBpsPercent(item.actual_return_bps)}
                  </strong>
                </p>
                <p className="muted">
                  Status:{" "}
                  <span className="badge">
                    {recordingStatus(state, item.actual_return_late_entry)}
                  </span>
                  {item.actual_return_recorded_at &&
                    ` · recorded ${dateTime(item.actual_return_recorded_at)} by ${recorderName(item.actual_return_recorded_by)}`}
                </p>
                <p className="muted">
                  {state.investment_count} funded investment
                  {state.investment_count === 1 ? "" : "s"} ·{" "}
                  {ugx(state.principal_ugx)} principal · projected profit{" "}
                  {ugx(state.projected_profit_ugx)}
                  {state.actual_profit_ugx != null &&
                    ` · actual profit ${ugx(state.actual_profit_ugx)} · total value ${ugx(state.total_value_ugx ?? 0)}`}
                </p>
                {state.can_record && (
                  <CycleActualReturnForm
                    cycleId={item.id}
                    currentBps={item.actual_return_bps}
                  />
                )}
              </section>
            )}
          </article>
        );
      })}
    </>
  );
}
