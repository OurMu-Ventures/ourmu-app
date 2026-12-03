import type { Metadata } from "next";
import { accountHref, resolveInvestmentAccount } from "@/lib/investment-accounts";
import Link from "next/link";
import { investmentReturnView } from "@/lib/actual-returns";
import { requireInvestor } from "@/lib/auth";
import { setPastInvestmentsHidden } from "@/actions/dashboard-preferences";
import { hidesPastInvestments } from "@/lib/dashboard-preferences";
import { InvestmentCard } from "@/components/InvestmentCard";
import {
  CurrentOpportunityRate,
  PortfolioSummary,
} from "@/components/PortfolioOverview";
import { Button } from "@/components/ui/button";
import { PendingButton } from "@/components/ui/pending-button";
import { LinkStatus } from "@/components/ui/link-status";
import { date, dateTime } from "@/lib/format";
import { investmentStatusLabel } from "@/lib/partner-portfolio";
import {
  canChooseMaturity,
  investmentCycleTitle,
  investmentRecordedDate,
  investmentTitle,
  isPastInvestment,
  pendingReinvestmentCycle,
} from "@/lib/investments";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Overview" };

export default async function DashboardPage({ searchParams = Promise.resolve({}) }: { searchParams?: Promise<{ account?: string }> } = {}) {
  const profile = await requireInvestor();
  const { selected, accounts } = await resolveInvestmentAccount(profile.id, (await searchParams).account);
  const supabase = await createClient();
  const now = new Date().toISOString();
  const [{ data: investments }, { data: cycle }, { data: kin }, hidePast] =
    await Promise.all([
      supabase
        .from("investments")
        .select(
          "*,investment_cycles(name,status,maturity_date,opens_at,actual_return_bps,legacy_settlement),investment_receipts!investment_receipts_investment_id_fkey(source,transaction_date),maturity_instructions!maturity_instructions_investment_id_fkey(status,choice,investment_cycles!maturity_instructions_target_cycle_id_fkey(name,maturity_date))",
        )
        .eq("investor_id", profile.id)
        .in("account_id", selected ? [selected.id] : accounts.map((account) => account.id))
        .neq("status", "cancelled")
        .order("requested_at", { ascending: false }),
      supabase
        .from("investment_cycles")
        .select("*")
        .eq("status", "open")
        .lte("opens_at", now)
        .gt("closes_at", now)
        .maybeSingle(),
      supabase
        .from("next_of_kin")
        .select("id")
        .eq("user_id", profile.id)
        .maybeSingle(),
      hidesPastInvestments(profile.id),
    ]);
  const activeInvestments = (investments ?? []).filter((item) =>
    ["reserved", "active"].includes(item.status),
  );
  const maturedInvestments = (investments ?? []).filter(
    (item) => item.status === "matured",
  );
  const principal = activeInvestments.reduce(
    (sum, item) => sum + Number(item.principal_ugx),
    0,
  );
  const activeReturns = activeInvestments.map((item) =>
    investmentReturnView(item, item.investment_cycles),
  );
  const projected = activeReturns.reduce((sum, view) => sum + view.valueUgx, 0);
  const actualCount = activeReturns.filter(
    (view) => view.basis === "actual",
  ).length;
  const pastCount = (investments ?? []).filter((item) =>
    isPastInvestment(item, item.maturity_instructions?.status),
  ).length;
  const listed = hidePast
    ? (investments ?? []).filter(
        (item) => !isPastInvestment(item, item.maturity_instructions?.status),
      )
    : (investments ?? []);
  const eligible = profile.kyc_status === "verified" && Boolean(kin);
  return (
    <>
      <p className="eyebrow">{selected?.name ?? "All accounts"}</p>
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>
        Good day, {profile.legal_name.split(" ")[0]}.
      </h1>
      {profile.is_test && (
        <div className="notice">
          <strong>Test account.</strong> All amounts and placements shown for
          this account are sample data and are excluded from OURMU financial
          totals and cycle capacity.
        </div>
      )}
      {!eligible && (
        <div className="notice">
          <strong>Finish onboarding.</strong> KYC verification and next-of-kin
          details are required before requesting an investment.{" "}
          <Link href="/profile">
            Complete profile <LinkStatus label="Opening profile" />
          </Link>
        </div>
      )}
      <PortfolioSummary
        principal={principal}
        projected={projected}
        activeCount={activeInvestments.length}
        actualCount={actualCount}
        maturedCount={maturedInvestments.length}
      />
      <section style={{ marginTop: "2rem" }}>
        <div className="page-head">
          <div>
            <p className="eyebrow">Current opportunity</p>
            <h2>{cycle?.name ?? "No cycle is open"}</h2>
          </div>
          {cycle && eligible && (
            <Button asChild>
              <Link href={accountHref("/investments/new", selected?.id ?? null)}>
                Make an investment{" "}
                <LinkStatus label="Opening investment form" />
              </Link>
            </Button>
          )}
        </div>
        {cycle && (
          <div className="card">
            <p>
              Projected return{" "}
              <CurrentOpportunityRate
                projectedReturnBps={cycle.projected_return_bps}
              />{" "}
              · maturity <strong>{date(cycle.maturity_date)}</strong>.
            </p>
            <p className="muted">
              Cycle closes {dateTime(cycle.closes_at)}. Projection is not a
              guarantee.
            </p>
          </div>
        )}
      </section>
      <section style={{ marginTop: "2rem" }}>
        <div className="page-head">
          <div>
            <p className="eyebrow">Placement history</p>
            <h2>
              {hidePast
                ? "Your active investments"
                : "Your active and past investments"}
            </h2>
          </div>
          <div className="page-head-actions">
            {(hidePast || pastCount > 0) && (
              <form action={setPastInvestmentsHidden}>
                <input
                  type="hidden"
                  name="hide"
                  value={hidePast ? "false" : "true"}
                />
                <PendingButton
                  variant="ghost"
                  pendingLabel={hidePast ? "Showing…" : "Hiding…"}
                >
                  {hidePast ? "Show past investments" : "Hide past investments"}
                </PendingButton>
              </form>
            )}
            <Button asChild variant="secondary">
              <Link href="/investments">
                View all placements <LinkStatus label="Opening investments" />
              </Link>
            </Button>
          </div>
        </div>
        {hidePast && pastCount > 0 && (
          <p className="muted" style={{ marginTop: 0 }}>
            {pastCount === 1
              ? "1 past investment is hidden."
              : `${pastCount} past investments are hidden.`}{" "}
            They stay listed under View all placements.
          </p>
        )}
        <div className="cycle-list">
          {listed.map((item) => {
            const itemCycle = item.investment_cycles;
            const paid = item.payout_basis === "reported_paid";
            const maturityAction = canChooseMaturity(
              item,
              item.maturity_instructions?.status,
            );
            const returns = investmentReturnView(item, itemCycle);
            const defaultTitle = investmentCycleTitle(itemCycle?.name);
            return (
              <InvestmentCard
                key={item.id}
                depositUploadsEnabled={
                  process.env.DEPOSIT_SLIPS_ENABLED === "true" &&
                  item.record_origin === "portal"
                }
                item={{
                  investmentId: item.id,
                  accountName: accounts.find((account) => account.id === item.account_id)?.name,
                  alias: item.alias,
                  defaultTitle,
                  name: investmentTitle(item.alias, defaultTitle),
                  status: item.status,
                  statusLabel: paid
                    ? "Reported paid"
                    : investmentStatusLabel(item.status),
                  principalUgx: item.principal_ugx,
                  isPaid: paid,
                  returnBasis: returns.basis,
                  returnPending: returns.pending,
                  returnRevisable: returns.revisable,
                  profitUgx: returns.valueUgx - Number(item.principal_ugx),
                  payoutUgx: returns.valueUgx,
                  maturityDate: item.maturity_date,
                  startIso: item.requested_at,
                  recordedDate: investmentRecordedDate(
                    item.investment_receipts,
                    item.status,
                    item.requested_at,
                  ),
                  pendingReinvestment: pendingReinvestmentCycle(
                    item.maturity_instructions,
                    item.maturity_instructions?.investment_cycles,
                  ),
                  detailHref: accountHref(`/investments/${item.id}`, item.account_id),
                  detailLabel: maturityAction
                    ? "Withdraw or Re-invest"
                    : "View details",
                  detailStatus: maturityAction
                    ? "Opening maturity choices"
                    : "Opening investment details",
                  detailAction: maturityAction,
                }}
              />
            );
          })}
          {!investments?.length && (
            <article className="card">
              <p className="muted">
                Your placements will appear here once recorded.
              </p>
            </article>
          )}
          {Boolean(investments?.length) && !listed.length && (
            <article className="card">
              <p className="muted">
                You have no active investments right now.
              </p>
            </article>
          )}
        </div>
      </section>
    </>
  );
}
