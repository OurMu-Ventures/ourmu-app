import type { Metadata } from "next";
import {
  InvestmentAccountSwitcher,
  MoveInvestmentForm,
} from "@/components/InvestmentAccounts";
import { getInvestmentAccounts } from "@/lib/investment-accounts";
import { DepositSlips } from "@/components/DepositSlips";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import Link from "next/link";
import { notFound } from "next/navigation";
import { cancelInvestment } from "@/actions/investments";
import { CancelInvestmentButton } from "@/components/CancelInvestmentButton";
import { DownloadReceiptButton } from "@/components/DownloadReceiptButton";
import {
  MaturityConfirmAmountsForm,
  MaturityInstructionForm,
  type SavedDestination,
} from "@/components/maturity-forms";
import { requireInvestor } from "@/lib/auth";
import { Button } from "@/components/ui/button";
import { LinkStatus } from "@/components/ui/link-status";
import { formatBpsPercent, investmentReturnView } from "@/lib/actual-returns";
import { date, dateTime, enumLabel, ugx } from "@/lib/format";
import {
  investmentStatusLabel,
  recordOriginLabel,
} from "@/lib/partner-portfolio";
import {
  safeFulfilledSplits,
  UNAVAILABLE_MATURITY_AMOUNTS,
  maturityInstructionTerms,
  maturityChoiceLabel,
  maturityPayoutDateIso,
} from "@/lib/maturity";
import {
  canChooseMaturity,
  investmentCycleTitle,
  investmentRecordedDate,
  pendingReinvestmentCycle,
  pendingReinvestmentDue,
  pendingReinvestmentText,
  reinvestmentLinks,
} from "@/lib/investments";
import {
  getCycleSummary,
  getMaturityInstruction,
  getOpenPortalCycle,
  getPartnerInvestment,
  listActivePayoutDestinations,
  listInvestmentAccountMoves,
} from "@/lib/queries/investments";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Investment" };

export default async function InvestmentPage({
  params,
  searchParams = Promise.resolve({}),
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ moved?: string }>;
}) {
  const profile = await requireInvestor();
  const { id } = await params;
  const { moved } = await searchParams;
  const supabase = await createClient();
  const data = await getPartnerInvestment(supabase, profile.id, id);
  if (!data) notFound();
  const [accounts, moves] = await Promise.all([
    getInvestmentAccounts(profile.id),
    listInvestmentAccountMoves(supabase, profile.id, id),
  ]);
  const account = accounts.find((account) => account.id === data.account_id);
  const accountName = (accountId: string) =>
    accounts.find((account) => account.id === accountId)?.name ?? "Another account";
  // Only whole reserved or active investments move, and only into open accounts.
  const moveDestinations =
    process.env.INVESTMENT_ACCOUNT_MOVES_ENABLED === "true" &&
    account &&
    (data.status === "reserved" || data.status === "active")
      ? accounts.filter(
          (option) => option.id !== account.id && !option.archived_at,
        )
      : [];
  const agreement = Array.isArray(data.investment_agreements)
    ? data.investment_agreements[0]
    : data.investment_agreements;
  // Placements a partner instructed offline (with a bank deposit) have no
  // electronic acceptance; their agreement evidence is held by OURMU staff.
  const acceptedOffline = (
    Array.isArray(data.bank_receipts) ? data.bank_receipts : [data.bank_receipts]
  ).some((payment) => payment?.allocation_kind === "offline_placement");
  const receiptRaw = (data as unknown as { investment_receipts?: unknown })
    .investment_receipts;
  const receipt = (Array.isArray(receiptRaw) ? receiptRaw[0] : receiptRaw) as
    | {
        id: string;
        receipt_number: string;
        pdf_status: string;
        source: string;
        transaction_date: string;
      }
    | undefined;
  const isMatured = canChooseMaturity(data);
  const nowIso = new Date().toISOString();
  const [instruction, destinations, assignedCycleRow] = isMatured
    ? await Promise.all([
        getMaturityInstruction(supabase, profile.id, id),
        listActivePayoutDestinations(supabase, profile.id),
        getOpenPortalCycle(supabase, nowIso),
      ])
    : [null, null, null];
  const recordedCycle = instruction?.target_cycle_id
    ? await getCycleSummary(supabase, instruction.target_cycle_id)
    : null;
  const instructionBasis =
    instruction?.amount_basis === "actual" ? "actual" : "projected";
  const instructionTerms = instruction
    ? maturityInstructionTerms(
        instruction.choice,
        instruction.requested_withdrawal_ugx,
      )
    : null;
  const assignedVersion = assignedCycleRow
    ? Array.isArray(assignedCycleRow.agreement_versions)
      ? assignedCycleRow.agreement_versions[0]
      : assignedCycleRow.agreement_versions
    : null;
  const assignedCycle = assignedCycleRow
    ? {
        id: assignedCycleRow.id,
        name: assignedCycleRow.name,
        maturity_date: assignedCycleRow.maturity_date,
        agreement_version_id: assignedCycleRow.agreement_version_id ?? "",
        agreement_title: assignedVersion?.title ?? "Participation agreement",
      }
    : null;
  const sourceCycle = Array.isArray(data.investment_cycles)
    ? data.investment_cycles[0]
    : data.investment_cycles;
  const returns = investmentReturnView(data, sourceCycle);
  const projectedRate = formatBpsPercent(data.projected_return_bps ?? 3000);
  const actualRate =
    returns.actualReturnBps == null
      ? null
      : formatBpsPercent(returns.actualReturnBps);
  const isCancellable = data.status === "reserved";
  const isExpired = data.status === "expired";
  const cycleTitle = investmentCycleTitle(sourceCycle?.name);
  const pendingCycle = pendingReinvestmentCycle(instruction, recordedCycle);
  const { reinvestedFrom, reinvestedInto } = reinvestmentLinks(data);
  const recordedDate = investmentRecordedDate(
    receipt,
    data.status,
    data.requested_at,
  );
  return (
    <>
      <InvestmentAccountSwitcher accounts={accounts} accountId={data.account_id ?? undefined} />
      <p className="back-link">
        <Link className="text-link" href="/investments">
          ← Back to investments
        </Link>
      </p>
      <p className="eyebrow">Investment record</p>
      <h1 className="page-title">
        {data.alias || cycleTitle}
      </h1>
      {data.alias && <p>{cycleTitle}</p>}
      <p>
        <span className="badge">
          {data.payout_basis === "reported_paid"
            ? "Reported paid"
            : investmentStatusLabel(data.status)}
        </span>
      </p>
      <p className="notice">Investment account: <strong>{account?.name ?? "Main Account"}</strong>. Maturity payouts and reinvestment are recorded against this account.</p>
      {moved === "1" && account && (
        <p className="success" role="status">
          Investment moved to <strong>{account.name}</strong>. Its amount,
          returns and maturity date are unchanged.
        </p>
      )}
      {data.status === "reserved" && data.record_origin === "portal" && (
        <DepositSlips
          investmentId={id}
          uploadsEnabled={process.env.DEPOSIT_SLIPS_ENABLED === "true"}
        />
      )}
      <div className="grid">
        <article className="card">
          <p className="muted">Principal</p>
          <p className="stat">{ugx(data.principal_ugx)}</p>
        </article>
        <article className="card">
          <p className="muted">
            {returns.basis === "paid"
              ? "Reported return paid"
              : returns.basis === "actual"
                ? `Actual return (${actualRate})`
                : `Projected return (${projectedRate})`}
          </p>
          <p className="stat">{ugx(returns.profitUgx)}</p>
          {returns.basis === "actual" && (
            <p className="muted">
              Projected {ugx(returns.projectedProfitUgx)} ({projectedRate})
            </p>
          )}
          {returns.pending && <p className="badge">Actual return pending</p>}
        </article>
        <article className="card">
          <p className="muted">
            {returns.basis === "paid"
              ? "Reported payout"
              : returns.basis === "actual"
                ? "Actual value"
                : "Projected value"}
          </p>
          <p className="stat">{ugx(returns.valueUgx)}</p>
          {returns.basis === "actual" && (
            <p className="muted">Projected {ugx(returns.projectedValueUgx)}</p>
          )}
        </article>
      </div>
      {returns.revisable && (
        <p className="notice">
          The actual return of {actualRate} for this cycle has been published
          and may still be revised until maturity on {date(data.maturity_date)}.
        </p>
      )}
      <div className="card" style={{ marginTop: "1rem" }}>
        <p>
          Cycle: <strong>{cycleTitle}</strong>
        </p>
        {recordedDate && (
          <p>
            {recordedDate.label}: <strong>{date(recordedDate.value)}</strong>
          </p>
        )}
        {reinvestedFrom && (
          <p>
            Reinvested from:{" "}
            <Link
              className="text-link"
              href={`/investments/${reinvestedFrom.investmentId}`}
            >
              {reinvestedFrom.cycleTitle}
            </Link>
          </p>
        )}
        {reinvestedInto && (
          <p>
            Reinvested into:{" "}
            <Link
              className="text-link"
              href={`/investments/${reinvestedInto.investmentId}`}
            >
              {reinvestedInto.cycleTitle}
            </Link>
          </p>
        )}
        {sourceCycle?.opens_at && sourceCycle?.closes_at && (
          <p className="muted">
            Investment window: {date(sourceCycle.opens_at)} –{" "}
            {date(sourceCycle.closes_at)}. This is when the cycle accepts
            investments.
          </p>
        )}
        <p>
          Maturity: <strong>{date(data.maturity_date)}</strong>
        </p>
        {data.status === "reserved" && (
          <p className="muted">
            No automatic expiry. This reservation stays pending until an
            administrator activates or expires it, or you cancel it. Transfer
            the exact amount shown. Payments must match the reserved cycle.
          </p>
        )}
        <p>
          Record source: <span className="badge">{recordOriginLabel(data.record_origin)}</span>
        </p>
        <p>
          Agreement status:{" "}
          <span className="badge">
            {agreement?.pdf_status
              ? enumLabel(agreement.pdf_status)
              : acceptedOffline
                ? "Accepted offline"
                : "Legacy agreement not digitized"}
          </span>
        </p>
        {!agreement && acceptedOffline && (
          <p className="muted">
            You accepted this cycle’s agreement with your instructions to OURMU
            staff, outside the portal. There is no electronic agreement
            document for this investment.
          </p>
        )}
        {agreement && (
          <Button asChild variant="secondary">
            <Link href={`/agreements/${agreement.id}`}>
              Open agreement <LinkStatus label="Opening agreement" />
            </Link>
          </Button>
        )}
        {data.status === "active" ? (
          <DownloadReceiptButton investmentId={data.id} />
        ) : receipt ? (
          receipt.pdf_status === "ready" ? (
            <Button asChild variant="secondary">
              <Link href={`/receipts/${receipt.id}`}>
                Download receipt {receipt.receipt_number}{" "}
                <LinkStatus label="Opening receipt" />
              </Link>
            </Button>
          ) : receipt.pdf_status === "failed" ? (
            <p className="notice">
              Receipt {receipt.receipt_number} generation failed. OURMU staff
              can retry it without reversing your investment.
            </p>
          ) : (
            <p className="muted">
              Receipt {receipt.receipt_number} is generating…
            </p>
          )
        ) : null}
        {isCancellable && (
          <div style={{ marginTop: "1rem" }}>
            <p className="muted" style={{ marginBottom: "0.5rem" }}>
              Reserved — transfer the exact amount shown or cancel this
              reservation.
            </p>
            <CancelInvestmentButton
              action={cancelInvestment}
              investmentId={data.id}
              variant="danger"
            />
          </div>
        )}
        {isExpired && (
          <p className="muted" style={{ marginTop: "1rem" }}>
            This reservation has expired and cannot be activated. Contact our
            team if you already transferred funds; do not pay again.
          </p>
        )}
      </div>
      {(moveDestinations.length > 0 || Boolean(moves?.length)) && (
        <div className="card" style={{ marginTop: "1rem" }}>
          <p className="eyebrow">Investment account</p>
          <h2>
            {moveDestinations.length > 0
              ? "Move to another account"
              : "Account moves"}
          </h2>
          {account && moveDestinations.length > 0 && (
            <>
              <p className="muted" style={{ marginBottom: "1rem" }}>
                Move this whole investment to another of your open accounts.
                Future reinvestment of it will use the new account.
              </p>
              <MoveInvestmentForm
                investmentId={data.id}
                from={account}
                destinations={moveDestinations}
              />
            </>
          )}
          {Boolean(moves?.length) && (
            <>
              <h3 className="eyebrow" style={{ marginTop: "1.5rem" }}>
                Account history
              </h3>
              <ul>
                {moves!.map((entry) => (
                  <li key={entry.id}>
                    Moved from {accountName(entry.from_account_id)} to{" "}
                    {accountName(entry.to_account_id)} on{" "}
                    {dateTime(entry.moved_at)}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {pendingCycle && (
        <p className="notice">
          {pendingReinvestmentText(
            pendingCycle,
            pendingReinvestmentDue(pendingCycle),
          )}
        </p>
      )}
      {data.offline_settlement_id && (
        <p className="notice">
          This matured placement was reinvested under recorded offline
          authorization. <Link href="/investments">View your investments</Link>{" "}
          for the resulting placement.
        </p>
      )}
      {isMatured && (
        <div className="card" style={{ marginTop: "1rem" }}>
          <p className="eyebrow">Matured investment choices</p>
          <h2>What should happen to this placement?</h2>
          {returns.basis === "actual" ? (
            <p>
              Actual return <strong>{actualRate}</strong> (
              {ugx(returns.profitUgx)}) on {ugx(data.principal_ugx)} principal,
              against a projected {projectedRate} (
              {ugx(returns.projectedProfitUgx)}). Payouts are scheduled for{" "}
              <strong>{date(maturityPayoutDateIso(data.maturity_date))}</strong>
              .
            </p>
          ) : (
            <p>
              Projected return <strong>{projectedRate}</strong> (
              {ugx(data.projected_return_ugx)}) on {ugx(data.principal_ugx)}{" "}
              principal. Payouts are scheduled for{" "}
              <strong>{date(maturityPayoutDateIso(data.maturity_date))}</strong>
              . The amount actually paid follows the return recorded by the
              fund, which may differ from this projection.
            </p>
          )}
          {returns.pending && (
            <p className="notice">
              <strong>Actual return pending.</strong> You can request a full withdrawal
              now and review any revised amount before settlement. Reinvestment
              becomes available when the actual return is recorded.
            </p>
          )}
          {instructionTerms && <p className="muted">{instructionTerms}</p>}
          {instruction?.status === "requested" && (
            <>
              <div className="success">
                <h3>Your recorded maturity choice</h3>
                <p>
                  <strong>{maturityChoiceLabel(instruction.choice)}</strong> (
                  {instructionBasis} payout{" "}
                  {ugx(instruction.projected_payout_ugx)} · {instructionBasis}{" "}
                  reinvestment {ugx(instruction.projected_reinvest_ugx)}
                  ). You can revise it until our team begins processing.
                </p>
              </div>
              {instruction.choice === "reinvest_all" &&
                instruction.needs_resolution && (
                  <p className="notice">
                    Your reinvestment is not active yet. Our team needs to
                    review it first.
                  </p>
                )}
              {instruction.resolution_notes && (
                <p className="notice">
                  Our team asked for a revision:{" "}
                  <strong>{instruction.resolution_notes}</strong>
                </p>
              )}
            </>
          )}
          {(!instruction || instruction.status === "requested") && (
            <>
              {!assignedCycle && returns.actualReturnBps != null && (
                <p className="notice">
                  Reinvestment is currently unavailable; no eligible cycle is
                  open. Full withdrawal remains available.
                </p>
              )}
              <MaturityInstructionForm
                limitUgx={effectiveInvestmentLimit(
                  profile.investment_limit_ugx,
                )}
                investmentId={data.id}
                principalUgx={Number(data.principal_ugx)}
                returnUgx={returns.profitUgx}
                returnBasis={
                  returns.basis === "actual" ? "actual" : "projected"
                }
                actualReturnBps={returns.actualReturnBps}
                savedDestinations={(destinations ?? []) as SavedDestination[]}
                assignedCycle={assignedCycle}
                existingChoice={instruction?.choice}
                existingWithdrawalUgx={instruction?.requested_withdrawal_ugx}
                isRevision={!!instruction}
              />
            </>
          )}
          {instruction?.status === "processing" && (
            <>
              <p className="notice">
                Your choice (
                <strong>{maturityChoiceLabel(instruction.choice)}</strong>) is
                being processed by our team and can no longer be revised.
              </p>
              {instruction.proposed_actual_roi_ugx != null &&
                instruction.confirmed_actual_roi_ugx !==
                  instruction.proposed_actual_roi_ugx &&
                (() => {
                  const proposed = safeFulfilledSplits(
                    Number(data.principal_ugx),
                    Number(instruction.proposed_actual_roi_ugx),
                    instruction.choice,
                    instruction.requested_withdrawal_ugx == null
                      ? undefined
                      : {
                          requestedWithdrawalUgx: Number(
                            instruction.requested_withdrawal_ugx,
                          ),
                          projectedPayoutUgx: Number(
                            instruction.projected_payout_ugx,
                          ),
                          projectedReinvestUgx: Number(
                            instruction.projected_reinvest_ugx,
                          ),
                          projectedTotalUgx:
                            Number(instruction.projected_payout_ugx) +
                            Number(instruction.projected_reinvest_ugx),
                        },
                  );
                  if (!proposed)
                    return (
                      <p className="notice">{UNAVAILABLE_MATURITY_AMOUNTS}</p>
                    );
                  return (
                    <MaturityConfirmAmountsForm
                      instructionId={instruction.id}
                      proposedRoiUgx={Number(
                        instruction.proposed_actual_roi_ugx,
                      )}
                      proposedPayoutUgx={proposed.payoutUgx}
                      proposedReinvestUgx={proposed.reinvestUgx}
                    />
                  );
                })()}
            </>
          )}
          {instruction?.status === "fulfilled" &&
            instruction.choice === "reinvest_all" && (
              <div className="success" role="status">
                <h3>Your reinvestment is active</h3>
                <p>
                  {ugx(instruction.actual_reinvest_ugx ?? 0)} was reinvested:
                  your principal plus an actual return of{" "}
                  {ugx(instruction.actual_roi_ugx ?? 0)}. Your receipt is sent
                  by email.
                </p>
              </div>
            )}
          {instruction?.status === "fulfilled" &&
            instruction.choice !== "reinvest_all" && (
            <p className="notice">
              Fulfilled: payout {ugx(instruction.actual_payout_ugx ?? 0)} ·
              reinvestment {ugx(instruction.actual_reinvest_ugx ?? 0)} from an
              actual return of {ugx(instruction.actual_roi_ugx ?? 0)}.
            </p>
          )}
        </div>
      )}
    </>
  );
}
