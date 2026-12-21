import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { z } from "zod";

import { AgreementDocument } from "@/components/AgreementDocument";
import { renderAgreementProjectedRate } from "@/lib/agreements/projected-rate";
import { requireInvestor } from "@/lib/auth";
import { createClient } from "@/lib/supabase/server";

export const metadata: Metadata = { title: "Participation agreement" };

export default async function ParticipationAgreementPage({
  params,
  searchParams = Promise.resolve({}),
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ cycle?: string }>;
}) {
  await requireInvestor();
  const { id } = await params;
  const supabase = await createClient();
  const { data: agreement } = await supabase
    .from("agreement_versions")
    .select("title,version,template_markdown")
    .eq("id", id)
    .eq("is_legally_approved", true)
    .not("published_at", "is", null)
    .maybeSingle();

  if (!agreement) notFound();

  let markdown = agreement.template_markdown;
  const cycleId = (await searchParams).cycle;
  if (cycleId !== undefined) {
    if (!z.uuid().safeParse(cycleId).success) notFound();
    const { data: cycle } = await supabase
      .from("investment_cycles")
      .select("projected_return_bps")
      .eq("id", cycleId)
      .eq("agreement_version_id", id)
      .maybeSingle();
    if (!cycle) notFound();
    markdown = renderAgreementProjectedRate(markdown, cycle.projected_return_bps);
  }

  return (
    <>
      <p className="eyebrow">Agreement version {agreement.version}</p>
      <h1 className="page-title">
        {agreement.title}
      </h1>
      <p className="notice">
        Review this agreement before accepting it. Details shown in double
        braces are filled from your investment request in the final agreement.
      </p>
      <AgreementDocument markdown={markdown} />
    </>
  );
}
