import type { Metadata } from "next";
import Link from "next/link";
import { resolveClosure } from "@/actions/admin";
import { NewsletterReadingAnalytics } from "@/components/NewsletterReadingAnalytics";
import { PendingButton } from "@/components/ui/pending-button";
import { requireAdmin } from "@/lib/auth";
import { ugx, unitsSummary } from "@/lib/format";
import {
  closureRequesterName,
  getAdminOverview,
  overviewFigures,
} from "@/lib/queries/admin-overview";
import { createAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Admin overview" };

export default async function AdminPage() {
  const profile = await requireAdmin();
  const overview = await getAdminOverview(createAdminClient(), () => ({
    adminId: profile.id,
    adminAal2: true,
  }));
  const {
    returnsRequired,
    pending,
    awaitingActivation,
    active,
    failed,
    closures,
    closuresError,
    cycle,
    reserved,
    oldestPendingError,
  } = overview;
  if (oldestPendingError)
    throw new Error("Unable to load the oldest pending reservation");
  // eslint-disable-next-line react-hooks/purity -- server-rendered queue age at request time
  const now = Date.now();
  const { oldestPendingHours, oldestPendingAge, used } = overviewFigures(
    overview,
    now,
  );
  return (
    <>
      <p className="eyebrow">Operations</p>
      <h1 className="page-title">Admin overview</h1>
      <p>
        <Link className="text-link" href="/admin/reports">
          Open the investment activity report
        </Link>
      </p>
      {returnsRequired.length > 0 && (
        <div className="notice actual-return-required" role="alert">
          <strong>Actual return required</strong> for{" "}
          {returnsRequired.map((item) => item.name).join(", ")}. Settlement is
          blocked until it is recorded.{" "}
          <Link href="/admin/cycles">Record it on the Cycles page</Link>.
        </div>
      )}
      <div className="grid">
        <article className="card">
          <p className="muted">Pending applications</p>
          <p className="stat">{pending ?? 0}</p>
          <Link href="/admin/applications?tab=review">Review applications</Link>
        </article>
        <article className="card">
          <p className="muted">Awaiting activation</p>
          <p className="stat">{awaitingActivation ?? 0}</p>
          <Link href="/admin/activations">Review activations</Link>
          <p>
            Oldest pending: <strong>{oldestPendingAge}</strong>
          </p>
          <p
            className={
              oldestPendingHours !== null && oldestPendingHours >= 72
                ? "notice"
                : "muted"
            }
          >
            Review pending reservations daily; follow up after 3 days. Verify
            bank receipts before expiring.
          </p>
        </article>
        <article className="card">
          <p className="muted">Active investments</p>
          <p className="stat">{active ?? 0}</p>
        </article>
        <article className="card">
          <p className="muted">Failed jobs</p>
          <p className="stat">{failed ?? 0}</p>
          <Link href="/admin/jobs">View jobs</Link>
        </article>
        <article className="card">
          <p className="muted">Open-cycle capacity</p>
          <p className="stat">
            {cycle
              ? `${unitsSummary(used)} / ${unitsSummary(cycle.capacity_units ?? 0)} units`
              : "—"}
          </p>
        </article>
        <article className="card">
          <p className="muted">Reserved + active principal</p>
          <p className="stat">
            {ugx(
              (reserved ?? []).reduce(
                (sum, item) => sum + Number(item.principal_ugx),
                0,
              ),
            )}
          </p>
        </article>
      </div>
      <NewsletterReadingAnalytics />
      <section style={{ marginTop: "2rem" }}>
        <h2>Closure requests</h2>
        {closuresError ? (
          <p role="alert" className="notice">
            Closure requests could not be loaded. Refresh the page to try again.
          </p>
        ) : closures?.length === 0 ? (
          <p className="muted">No pending closure requests.</p>
        ) : null}
        {(!closuresError ? (closures ?? []) : []).map((item) => {
          return (
            <div className="card" key={item.id}>
              <p>
                <strong>{closureRequesterName(item.profiles)}</strong>{" "}
                · {item.reason || "No reason provided"}
              </p>
              <form action={resolveClosure} className="form-grid">
                <input type="hidden" name="closureId" value={item.id} />
                <label>
                  Resolution notes
                  <input name="notes" />
                </label>
                <label>
                  Outcome
                  <select name="outcome">
                    <option value="resolved">Resolve and close</option>
                    <option value="declined">Decline and restore access</option>
                  </select>
                </label>
                <PendingButton pendingLabel="Recording…">
                  Record outcome
                </PendingButton>
              </form>
            </div>
          );
        })}
      </section>
    </>
  );
}
