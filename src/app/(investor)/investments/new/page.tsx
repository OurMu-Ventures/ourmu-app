import type { Metadata } from "next";
import Link from "next/link";
import { accountHref } from "@/lib/investment-account-context";
import { resolveInvestmentAccount } from "@/lib/investment-accounts";
import { InvestmentRequestForm } from "@/components/forms";
import { effectiveInvestmentLimit } from "@/lib/investment-limits";
import { requireInvestor } from "@/lib/auth";
import { InfoHint } from "@/components/InfoHint";
import { bpsToPercent, date, dateTime } from "@/lib/format";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "New investment" };

export default async function NewInvestmentPage({
  searchParams = Promise.resolve({}),
}: { searchParams?: Promise<{ account?: string }> } = {}) {
  const profile = await requireInvestor();
  const { selected, accounts } = await resolveInvestmentAccount(
    profile.id,
    (await searchParams).account,
  );
  const supabase = await createClient();
  if (!selected || selected.archived_at)
    return (
      <>
        <p className="eyebrow">New investment</p>
        <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>Choose an investment account</h1>
        <p>Select the account for this investment.</p>
        <div className="cycle-list">
          {accounts
            .filter((account) => !account.archived_at)
            .map((account) => (
              <Link
                className="card"
                key={account.id}
                href={accountHref("/investments/new", account.id)}
              >
                Invest in {account.name}
              </Link>
            ))}
        </div>
      </>
    );
  const now = new Date().toISOString();
  const [{ data: cycle }, { data: kin }, { data: bank }] = await Promise.all([
    supabase
      .from("investment_cycles")
      .select("*,agreement_versions(id,title,version,content_hash)")
      .eq("status", "open")
      .lte("opens_at", now)
      .gt("closes_at", now)
      .maybeSingle(),
    supabase
      .from("next_of_kin")
      .select("id")
      .eq("user_id", profile.id)
      .maybeSingle(),
    supabase
      .from("bank_instructions")
      .select("*")
      .eq("is_active", true)
      .maybeSingle(),
  ]);
  if (!cycle)
    return (
      <>
        <p className="eyebrow">New investment</p>
        <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>No cycle is open</h1>
        <p>OURMU will email approved partners when a new cycle is available.</p>
      </>
    );
  if (!kin)
    return (
      <>
        <p className="eyebrow">New investment</p>
        <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>Complete your profile first</h1>
        <p>Next-of-kin details are required for the final agreement.</p>
      </>
    );
  if (profile.kyc_status !== "verified")
    return (
      <>
        <p className="eyebrow">New investment</p>
        <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>KYC verification is required</h1>
        <p>
          An administrator must complete offline verification before you can
          invest.
        </p>
      </>
    );
  const agreement = Array.isArray(cycle.agreement_versions)
    ? cycle.agreement_versions[0]
    : cycle.agreement_versions;
  return (
    <>
      <p className="eyebrow">New investment</p>
      <h1 style={{ fontSize: "clamp(2.2rem,5vw,4rem)" }}>{cycle.name}</h1>
      <div className="grid">
        <article className="card">
          <p className="muted">
            Projected return{" "}
            <InfoHint
              label="How the projected return rate works"
              text="The rate applied to principal to estimate the payout. This is a projection, not a guarantee."
            />
          </p>
          <p className="stat">{bpsToPercent(cycle.projected_return_bps)}%</p>
        </article>
        <article className="card">
          <p className="muted">Maturity</p>
          <p className="stat">{date(cycle.maturity_date)}</p>
        </article>
      </div>
      <section className="card" style={{ marginTop: "1rem" }}>
        <h2>Invest in {selected.name}</h2>
        <p className="muted">
          Each request creates a separate investment placement. You may make
          multiple placements in this monthly cycle, subject to your cumulative
          cycle limit and the remaining cycle capacity. The cycle is assigned
          automatically from your verified payment timestamp.
        </p>
        <p className="muted">
          Current cycle closes {dateTime(cycle.closes_at)}. Reservations do not
          expire automatically. Payments must still match the reserved cycle;
          contact our team if the cycle closes before you transfer.
        </p>
        <InvestmentRequestForm
          accountId={selected.id}
          accountName={selected.name}
          limitUgx={effectiveInvestmentLimit(profile.investment_limit_ugx)}
          cycleId={cycle.id}
          agreementId={agreement.id}
          agreementTitle={agreement?.title ?? "Current agreement"}
        />
      </section>
      {bank && (
        <section className="card" style={{ marginTop: "1rem" }}>
          <h2>Receiving bank</h2>
          <p>
            <strong>{bank.bank_name}</strong>
            <br />
            {bank.account_name}
            <br />
            {bank.account_number}
            <br />
            {bank.branch}
          </p>
          <p>{bank.instructions}</p>
          <p className="notice">
            Transfer only after reserving. Use the exact amount shown on your
            reservation.
          </p>
        </section>
      )}
    </>
  );
}
