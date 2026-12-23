import type { Metadata } from "next";
import { accountHref, resolveInvestmentAccount } from "@/lib/investment-accounts";
import Link from "next/link";
import { cancelInvestment } from "@/actions/investments";
import { CancelInvestmentButton } from "@/components/CancelInvestmentButton";
import { InvestmentCard } from "@/components/InvestmentCard";
import { Button } from "@/components/ui/button";
import { LinkStatus } from "@/components/ui/link-status";
import { requireInvestor } from "@/lib/auth";
import {
  listPartnerInvestments,
  placementCardView,
} from "@/lib/queries/investments";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Investments" };

export default async function InvestmentsPage({ searchParams = Promise.resolve({}) }: { searchParams?: Promise<{ account?: string }> } = {}) {
  const profile = await requireInvestor();
  const { selected, accounts } = await resolveInvestmentAccount(profile.id, (await searchParams).account);
  const supabase = await createClient();
  const data = await listPartnerInvestments(
    supabase,
    profile.id,
    selected ? [selected.id] : accounts.map((account) => account.id),
  );
  return (
    <>
      <div className="page-head">
        <div>
          <p className="eyebrow">{selected?.name ?? "All accounts"}</p>
          <h1 className="page-title">Investments</h1>
        </div>
        <Button asChild>
          <Link href={accountHref("/investments/new", selected?.id ?? null)}>
            Make an investment <LinkStatus label="Opening investment form" />
          </Link>
        </Button>
      </div>
      <div className="cycle-list">
        {(data ?? []).map((item) => {
          const card = placementCardView(item, accounts);
          const isCancellable = item.status === "reserved";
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
              actions={
                isCancellable ? (
                  <CancelInvestmentButton
                    action={cancelInvestment}
                    investmentId={item.id}
                  />
                ) : undefined
              }
            />
          );
        })}
        {!data?.length && <p className="muted">No investment records yet.</p>}
      </div>
      <p className="notice" style={{ marginTop: "1rem" }}>
        Missing an investment or spotted an incorrect record? Email{" "}
        <a href="mailto:community@ourmu.org">community@ourmu.org</a> and include
        any supporting documentation, such as receipts or deposit confirmations.
      </p>
    </>
  );
}
