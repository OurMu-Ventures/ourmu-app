import type { Metadata } from "next";
import Link from "next/link";
import { AdminPayoutDestinationForm } from "@/components/admin-payout-destination-form";
import { beginMaturityProcessing } from "@/actions/maturity";
import {
  MaturityFulfillmentForm,
  InPersonMaturityConfirmationForm,
  MaturityReopenForm,
} from "@/components/maturity-forms";
import { PendingButton } from "@/components/ui/pending-button";
import { requireAdmin } from "@/lib/auth";
import { formatBpsPercent } from "@/lib/actual-returns";
import { dateTime, enumLabel, ugx } from "@/lib/format";
import {
  UNAVAILABLE_MATURITY_AMOUNTS,
  maturityChoiceLabel,
} from "@/lib/maturity";
import {
  getMaturityHeldReasons,
  listMaturityInstructions,
  maturityInstructionFacts,
  revealDestination,
} from "@/lib/queries/maturity";
import { createAdminClient } from "@/lib/supabase/admin";

export const metadata: Metadata = { title: "Maturity instructions" };

export default async function AdminMaturitiesPage({
  searchParams,
}: { searchParams?: Promise<{ tab?: string; page?: string }> }) {
  await requireAdmin();
  const admin = createAdminClient();
  const params = await searchParams;
  const tab = params?.tab === "history" || params?.tab === "reinvestments"
    ? params.tab : "withdrawals";
  const parsedPage = Number(params?.page ?? 1);
  const page = Number.isSafeInteger(parsedPage) && parsedPage > 0 ? parsedPage : 1;
  const pageSize = 25;
  const { items, count, error } = await listMaturityInstructions(admin, {
    tab,
    from: (page - 1) * pageSize,
    to: page * pageSize - 1,
  });
  if (error) throw new Error("Unable to load maturity instructions.");
  const heldReason = await getMaturityHeldReasons(admin, items);
  return (
    <>
      <p className="eyebrow">Maturity review</p>
      <h1 className="page-title">
        Maturity instructions
      </h1>
      <p className="notice">
        Review each partner choice, verify the revealed payout destination
        against the external transfer, and approve reinvestments. Dobolo
        (reinvest everything) activates as soon as a partner chooses it; it
        waits here only when a check failed. Settlement
        uses the actual return recorded for the source cycle on the Cycles
        page and stays blocked until it exists; cycles settled before
        cycle-wide returns keep per-investment ROI entry. Instruction status (requested, processing,
        fulfilled) is separate from the investment&apos;s matured status.
        Revisions lock once processing begins. A changed actual ROI needs
        partner confirmation before anything moves, and held instructions are
        resolved by reopening them for partner revision — never silently.
      </p>
      <nav aria-label="Maturity views" className="admin-investment-pagination">
        {(["withdrawals", "reinvestments", "history"] as const).map((view) => (
          <Link key={view} href={`/admin/maturities?tab=${view}`}
            className={tab === view ? "button" : "button-secondary"}
            aria-current={tab === view ? "page" : undefined}>
            {view === "withdrawals" ? "Withdrawals" : view === "reinvestments" ? "Reinvestments" : "History"}
          </Link>
        ))}
      </nav>
      <p className="muted">
        {tab === "history" ? "Completed and reported-paid instructions." :
          tab === "withdrawals" ? "Pending requests with a payout. Mixed withdrawal and reinvestment requests also appear under Reinvestments." :
          "Pending requests with a reinvestment. Mixed requests share the same instruction and processing status with Withdrawals."}
      </p>
      <p><Link href="/admin/maturities/offline">Offline authorizations for unclaimed imported partners</Link></p>
      {await Promise.all(
        items.map(async (item) => {
          // Authorized reveal: this AAL2-gated console decrypts the
          // partner's saved payout destination so the admin can see where to
          // send the money and verify it before marking a payout fulfilled.
          const {
            partner,
            source,
            alreadyPaid,
            target,
            destinationRow,
            instructionTerms,
            sourceCycle,
            cycleRoi,
            actualReturnPending,
            awaitingConfirmation,
            customBasis,
            proposal,
            acceptedAmounts,
            actualReturn,
            canSaveDestination,
            canBeginProcessing,
            heldOnChoice,
            canFulfill,
            canRecordInPersonConfirmation,
            canReopen,
          } = maturityInstructionFacts(item);
          const destination = alreadyPaid
            ? null
            : await revealDestination(destinationRow ?? null);
          return (
            <article
              className="card"
              style={{ marginBottom: "1rem" }}
              key={item.id}
            >
              <div className="page-head">
                <div>
                  <h2>
                    {partner?.legal_name ?? "Partner"} ·{" "}
                    {maturityChoiceLabel(item.choice)}
                  </h2>
                  <p>
                    Account: {source?.investment_accounts?.name ?? "Main Account"} ·{" "}
                    Principal {ugx(source?.principal_ugx ?? 0)} ·{" "}
                    {item.amount_basis === "actual" ? "actual" : "projected"}{" "}
                    payout {ugx(item.projected_payout_ugx)} ·{" "}
                    {item.amount_basis === "actual" ? "actual" : "projected"}{" "}
                    reinvestment {ugx(item.projected_reinvest_ugx)} · requested{" "}
                    {dateTime(item.created_at)}
                    {target ? ` · target ${target.name}` : ""}
                    {item.revision_count > 0 &&
                      ` · revised ${item.revision_count}×`}
                  </p>
                </div>
                <span className="badge">
                  {alreadyPaid
                    ? "Reported paid"
                    : item.needs_resolution
                      ? "Needs resolution"
                      : awaitingConfirmation
                        ? "Awaiting partner"
                        : enumLabel(item.status)}
                </span>
              </div>
              {instructionTerms && <p className="muted">{instructionTerms}</p>}
              {!alreadyPaid && (
                <p className="muted">
                  Amounts above are on the{" "}
                  {item.amount_basis === "actual"
                    ? `actual return (${formatBpsPercent(item.basis_actual_return_bps ?? 0)})`
                    : "projection"}{" "}
                  the partner accepted.{" "}
                  {cycleRoi != null && sourceCycle?.actual_return_bps != null
                    ? `Cycle actual return ${formatBpsPercent(sourceCycle.actual_return_bps)}: actual ROI ${ugx(cycleRoi)}.`
                    : sourceCycle?.legacy_settlement
                      ? "Legacy per-investment settlement cycle."
                      : ""}
                </p>
              )}
              {actualReturnPending && (
                <p className="notice actual-return-required">
                  <strong>Actual return pending</strong> for{" "}
                  {sourceCycle?.name ?? "the source cycle"}. Record it on the
                  Cycles page; fulfillment is blocked until then.
                </p>
              )}
              {proposal &&
                (proposal.split ? (
                  <p>
                    Proposed payout {ugx(proposal.split.payoutUgx)} · proposed
                    reinvestment {ugx(proposal.split.reinvestUgx)}
                  </p>
                ) : (
                  <p className="notice">{UNAVAILABLE_MATURITY_AMOUNTS}</p>
                ))}
              {alreadyPaid && (
                <p className="notice">
                  This investment was reported paid. Withdrawal and reinvestment
                  processing are unavailable.
                </p>
              )}
              {canSaveDestination && (
                <AdminPayoutDestinationForm instructionId={item.id} />
              )}
              {destination && (
                <div className="notice">
                  <strong>Payout destination (revealed for transfer).</strong>{" "}
                  {destination.channel === "bank" ? "Bank" : "Mobile money"} ·{" "}
                  {destination.provider_label} · {destination.account_name} ·{" "}
                  {destination.reference ??
                    `•••• ${destination.account_last_four ?? "****"}`}
                  {item.destination_verified_at
                    ? ` · verified ${dateTime(item.destination_verified_at)}`
                    : " · not yet verified"}
                </div>
              )}
              {item.target_cycle_id && (
                <p className="muted">
                  Agreement acceptance:{" "}
                  {item.agreement_accepted ? "accepted" : "not accepted"}
                  {item.acceptance_captured_at
                    ? ` by the partner at ${dateTime(item.acceptance_captured_at)}`
                    : item.standing_authorization_id
                      ? " via the partner's standing reinvest authorization (terms re-verified at fulfillment)"
                      : " (no partner acceptance captured)"}
                  {item.acceptance_user_agent
                    ? ` · ${item.acceptance_user_agent}`
                    : ""}
                </p>
              )}
              {!alreadyPaid && awaitingConfirmation && (
                <p className="notice">
                  Awaiting partner confirmation of the actual return{" "}
                  {ugx(item.proposed_actual_roi_ugx ?? 0)}. Nothing has been
                  paid or reinvested.
                </p>
              )}
              {canRecordInPersonConfirmation && target && item.target_cycle_id && proposal?.split && (
                <InPersonMaturityConfirmationForm
                  instructionId={item.id}
                  expectedUpdatedAt={item.updated_at}
                  targetCycleId={item.target_cycle_id}
                  reinvestUgx={proposal.split.reinvestUgx}
                  cycleName={target.name}
                  partnerName={partner?.legal_name ?? "Partner"}
                />
              )}
              {heldOnChoice && (
                <p className="notice">
                  Not activated automatically:{" "}
                  <strong>{heldReason(item.id) ?? "a check failed"}</strong>.
                  Resolve the cause, then begin processing. The partner can
                  still revise this choice until you do.
                </p>
              )}
              {canBeginProcessing && (
                  <form action={beginMaturityProcessing}>
                    <input type="hidden" name="instructionId" value={item.id} />
                    <PendingButton variant="secondary" pendingLabel="Working…">
                      Begin processing (locks revisions)
                    </PendingButton>
                  </form>
                )}
              {canFulfill && source && (
                  <MaturityFulfillmentForm
                    instructionId={item.id}
                    partnerName={partner?.legal_name ?? "Unknown partner"}
                    principalUgx={Number(source.principal_ugx)}
                    choice={item.choice}
                    targetCycleName={target?.name}
                    acceptedAmounts={acceptedAmounts}
                    customBasis={customBasis}
                    actualReturn={actualReturn}
                  />
                )}
              {canReopen && (
                  <>
                    {heldReason(item.id) && (
                      <p className="notice">
                        Held: <strong>{heldReason(item.id)}</strong>. Reopen
                        with notes so the partner can revise and re-confirm.
                      </p>
                    )}
                    <MaturityReopenForm instructionId={item.id} />
                  </>
                )}
              {item.resolution_notes && (
                <p className="muted">
                  Resolution notes: {item.resolution_notes}
                </p>
              )}
              {item.status === "fulfilled" && (
                <p className="muted">
                  Fulfilled{" "}
                  {item.fulfilled_at ? dateTime(item.fulfilled_at) : ""}: actual
                  ROI {ugx(item.actual_roi_ugx ?? 0)} · payout{" "}
                  {ugx(item.actual_payout_ugx ?? 0)}
                  {item.payout_reference
                    ? ` (ref ${item.payout_reference})`
                    : ""}{" "}
                  · reinvestment {ugx(item.actual_reinvest_ugx ?? 0)}.
                </p>
              )}
            </article>
          );
        }),
      )}
      {!items.length && <p className="muted">No instructions in this view.</p>}
      <nav aria-label="Maturity pagination" className="admin-investment-pagination">
        {page > 1 && <Link className="button-secondary" href={`/admin/maturities?tab=${tab}&page=${page - 1}`}>Previous</Link>}
        <span>Page {page} · {count ?? 0} instructions</span>
        {page * pageSize < (count ?? 0) && <Link className="button-secondary" href={`/admin/maturities?tab=${tab}&page=${page + 1}`}>Next</Link>}
      </nav>
    </>
  );
}
