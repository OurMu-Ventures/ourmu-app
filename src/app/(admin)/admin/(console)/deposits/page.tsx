import { renderAgreementProjectedRate } from "@/lib/agreements/projected-rate";
import type { Metadata } from "next";
import { randomUUID } from "node:crypto";
import Link from "next/link";
import { z } from "zod";

import { DepositAllocationForm } from "@/components/DepositAllocationForm";
import { requireAdmin } from "@/lib/auth";
import { kampalaDateOfIso } from "@/lib/cycle-assignment";
import { date, dateTime, ugx } from "@/lib/format";
import {
  listDepositPartners,
  loadDepositReview,
  recentBankDeposits,
} from "@/lib/queries/deposits";
import { createAdminClient } from "@/lib/supabase/admin";

const one = <T,>(value: T | T[] | null | undefined) =>
  (Array.isArray(value) ? value[0] : value) ?? null;

export const metadata: Metadata = { title: "Allocate bank deposit" };

export default async function AdminDepositsPage({
  searchParams,
}: {
  searchParams: Promise<{
    partner?: string | string[];
    paid?: string | string[];
    allocated?: string | string[];
  }>;
}) {
  await requireAdmin();
  const admin = createAdminClient();
  const params = await searchParams;
  const partnerId = z.uuid().safeParse(params.partner);
  const paid = z.iso.date().safeParse(params.paid);
  const allocatedId = z.uuid().safeParse(params.allocated);
  const today = kampalaDateOfIso(new Date().toISOString());

  const [{ data: partners, error: partnerError }, { data: deposits, error: depositError }] =
    await Promise.all([
      listDepositPartners(admin),
      recentBankDeposits(admin).limit(25),
    ]);
  if (partnerError || depositError)
    throw new Error(
      "Unable to load bank deposits. Apply the bank deposit migration before using this page.",
    );
  const partner = partnerId.success
    ? partners?.find((item) => item.id === partnerId.data)
    : undefined;

  let review: React.ReactNode = null;
  if (partner && paid.success) {
    const found = await loadDepositReview(admin, partner.id, paid.data, today);
    if (found.status === "future") {
      review = <p className="notice">The payment date cannot be in the future.</p>;
    } else if (found.status !== "ready") {
      review = (
        <p className="notice" role="alert">
          {found.status === "several_cycles"
            ? "More than one cycle covers this payment date. Ask staff to reconcile the cycle boundaries first."
            : "No investment cycle covers this payment date."}
        </p>
      );
    } else {
      const { cycle, agreement, closed } = found;
      review = (
        <>
          <h3>{cycle.name}</h3>
          <p>
            Payment date {date(paid.data)} falls in this cycle ({cycle.status}
            {closed ? ", closed" : ""}): opens {dateTime(cycle.opens_at)}, closes{" "}
            {dateTime(cycle.closes_at)}, matures {date(cycle.maturity_date)}.
            {closed &&
              " A payment received inside the cycle can be posted after it closes."}
          </p>
          <p className="muted">
            Partner limit {ugx(found.partnerLimitUgx)} · already in this cycle{" "}
            {ugx(found.partnerInCycleUgx)} across all accounts · cycle capacity used{" "}
            {ugx(found.cycleUsedUgx)} of {ugx(Number(cycle.capacity_ugx ?? 0))}
            {partner.is_test ? " (test partner: capacity exempt)" : ""}.
          </p>
          {agreement ? (
            <>
              <p>
                Cycle agreement <strong>{agreement.version}</strong> ({agreement.title}).
                New placements record that the partner accepted this agreement
                offline; no electronic acceptance or agreement PDF is created
                for them.
              </p>
              <details>
                <summary>Read the cycle agreement</summary>
                <pre style={{ whiteSpace: "pre-wrap" }}>{renderAgreementProjectedRate(agreement.template_markdown, cycle.projected_return_bps)}</pre>
              </details>
              <DepositAllocationForm
                // One request ID per rendered form makes retries idempotent.
                requestId={randomUUID()}
                investorId={partner.id}
                cycleId={cycle.id}
                agreementHash={agreement.content_hash}
                receivedDate={paid.data}
                today={today}
                accounts={found.accounts}
                reservations={found.reservations.map(
                  ({ requestedAt, ...item }) => ({
                    ...item,
                    requested: date(kampalaDateOfIso(requestedAt)),
                  }),
                )}
              />
            </>
          ) : (
            <p className="notice">
              This cycle has no approved, published agreement. Ask staff to
              review it before allocating.
            </p>
          )}
        </>
      );
    }
  }

  const allocated = allocatedId.success
    ? deposits?.find((item) => item.id === allocatedId.data)
    : undefined;
  return (
    <>
      <p className="eyebrow">Payments</p>
      <h1 className="page-title">Allocate bank deposit</h1>
      {allocated && (
        <div id="allocation-success" className="success" role="status" tabIndex={-1}>
          <strong>Deposit allocated.</strong>
          <p>
            {one(allocated.investor)?.legal_name ?? "Partner"} ·{" "}
            {allocated.bank_reference} · {ugx(Number(allocated.received_amount_ugx))}{" "}
            across {allocated.allocation_count} investments. Receipts will appear
            under Investments when ready.
          </p>
          <Link href="/admin/deposits">Dismiss</Link>
        </div>
      )}
      <p className="notice">
        Use this when one verified bank transfer pays for several investments of
        one partner. Check the bank statement independently. The partner’s
        retained instructions decide the split; the Uganda payment date decides
        the cycle. Pending reservations are funded in full; other amounts become
        new placements in the partner’s chosen accounts.
      </p>
      <section className="card" style={{ marginBottom: "1rem" }}>
        <h2>Review a deposit</h2>
        <form method="get" className="form">
          <label>
            Partner
            <select name="partner" defaultValue={partner?.id ?? ""} required>
              <option value="">Choose a partner</option>
              {(partners ?? []).map((item) => (
                <option key={item.id} value={item.id}>
                  {item.legal_name} · {item.email}
                  {item.is_test ? " · test" : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            Payment received date (Uganda)
            <input
              name="paid"
              type="date"
              max={today}
              defaultValue={paid.success ? paid.data : ""}
              required
            />
          </label>
          <button className="button-secondary">Review</button>
        </form>
        {review}
      </section>
      <h2>Recent deposits</h2>
      <p className="muted">
        Each bank transfer is listed once, with its allocations beneath it.
      </p>
      {!deposits?.length && <p className="muted">No split deposits recorded yet.</p>}
      {(deposits ?? []).map((item) => (
        <article className="card" key={item.id} style={{ marginBottom: "1rem" }}>
          <h3>
            {item.bank_reference} · {ugx(Number(item.received_amount_ugx))}
            {item.is_test ? " · test" : ""}
          </h3>
          <p>
            {one(item.investor)?.legal_name ?? "Partner"} · paid {date(item.received_date)}
            {item.received_at ? ` (${dateTime(item.received_at)})` : ""} ·{" "}
            {one(item.investment_cycles)?.name ?? "Cycle"}
          </p>
          <p className="muted">
            Posted {dateTime(item.posted_at)} by {one(item.poster)?.legal_name ?? "an administrator"} ·
            instructed {date(item.authorized_on)} by {item.authorization_method.replaceAll("_", " ")} ·
            evidence {item.evidence_reference}
          </p>
          <ul>
            {[...(item.bank_receipts ?? [])]
              .sort((a, b) => (a.deposit_line ?? 0) - (b.deposit_line ?? 0))
              .map((line) => (
                <li key={line.investment_id}>
                  {ugx(Number(line.received_amount_ugx))} ·{" "}
                  {one(one(line.investments)?.investment_accounts)?.name ?? "Account"} ·{" "}
                  {line.allocation_kind === "offline_placement"
                    ? "offline placement"
                    : "reservation"}{" "}
                  · {line.investment_id.slice(0, 8)}
                </li>
              ))}
          </ul>
        </article>
      ))}
    </>
  );
}
