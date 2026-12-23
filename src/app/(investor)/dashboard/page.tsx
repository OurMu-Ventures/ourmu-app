import type { Metadata } from "next";
import { accountHref, resolveInvestmentAccount } from "@/lib/investment-accounts";
import Link from "next/link";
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
import { isPastInvestment } from "@/lib/investments";
import {
  getOpenCycle,
  hasNextOfKin,
  listPartnerInvestments,
  placementCardView,
  portfolioTotals,
} from "@/lib/queries/investments";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Overview" };

export default async function DashboardPage({ searchParams = Promise.resolve({}) }: { searchParams?: Promise<{ account?: string }> } = {}) {
  const profile = await requireInvestor();
  const { selected, accounts } = await resolveInvestmentAccount(profile.id, (await searchParams).account);
  const supabase = await createClient();
  const now = new Date().toISOString();
  const [investments, cycle, kin, hidePast] = await Promise.all([
    listPartnerInvestments(
      supabase,
      profile.id,
      selected ? [selected.id] : accounts.map((account) => account.id),
    ),
    getOpenCycle(supabase, now),
    hasNextOfKin(supabase, profile.id),
    hidesPastInvestments(profile.id),
  ]);
  const { principal, projected, activeCount, actualCount, maturedCount } =
    portfolioTotals(investments ?? []);
  const pastCount = (investments ?? []).filter((item) =>
    isPastInvestment(item, item.maturity_instructions?.status),
  ).length;
  const listed = hidePast
    ? (investments ?? []).filter(
        (item) => !isPastInvestment(item, item.maturity_instructions?.status),
      )
    : (investments ?? []);
  const eligible = profile.kyc_status === "verified" && kin;
  return (
    <>
      <p className="eyebrow">{selected?.name ?? "All accounts"}</p>
      <h1 className="page-title">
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
          <Link className="text-link" href="/profile">
            Complete profile <LinkStatus label="Opening profile" />
          </Link>
        </div>
      )}
      <PortfolioSummary
        principal={principal}
        projected={projected}
        activeCount={activeCount}
        actualCount={actualCount}
        maturedCount={maturedCount}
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
            const card = placementCardView(item, accounts);
            return (
              <InvestmentCard
                key={item.id}
                depositUploadsEnabled={
                  process.env.DEPOSIT_SLIPS_ENABLED === "true" &&
                  item.record_origin === "portal"
                }
                item={{
                  ...card,
                  detailHref: accountHref(`/investments/${item.id}`, item.account_id),
                  detailLabel: card.detailAction
                    ? "Withdraw or Re-invest"
                    : "View details",
                  detailStatus: card.detailAction
                    ? "Opening maturity choices"
                    : "Opening investment details",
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
