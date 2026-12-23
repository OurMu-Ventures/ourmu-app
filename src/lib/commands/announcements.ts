import type { AdminCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { PARTNER_PORTAL_CAMPAIGN_KEY } from "@/lib/email-campaign";
import { processDueJobs, type ProcessDueJobsResult } from "@/lib/jobs";

// The command behind POST /api/admin/announcements/welcome/process. The route
// keeps its own same-origin, session and two-factor checks; this is what it
// does once they pass.

export type WelcomeCampaignBatch = {
  /** What this batch did. */
  jobs: ProcessDueJobsResult;
  /** The campaign's emails by state, after the batch. */
  sent: number;
  pending: number;
  running: number;
  failed: number;
  dead: number;
};

/**
 * Sends one batch (up to 10) of the released welcome campaign's queued emails
 * and reports how many are in each state afterwards.
 */
export async function processWelcomeCampaignBatch(
  ctx: AdminCtx,
): Promise<CommandResult<WelcomeCampaignBatch>> {
  const admin = ctx.db;
  const { data: campaign } = await admin
    .from("email_campaigns")
    .select("id,status")
    .eq("campaign_key", PARTNER_PORTAL_CAMPAIGN_KEY)
    .maybeSingle();
  if (!campaign || campaign.status !== "released")
    return fail("campaign_not_released", "The campaign has not been released.");

  const batch = await processDueJobs(10, campaign.id);
  const { data: jobs, error } = await admin
    .from("jobs")
    .select("status")
    .eq("entity_type", "email_campaign")
    .eq("entity_id", campaign.id)
    .limit(500);
  if (error)
    return fail(
      "campaign_status_unreadable",
      "Campaign status could not be read.",
    );

  const counts = (jobs ?? []).reduce(
    (result, job) => {
      result[job.status] = (result[job.status] ?? 0) + 1;
      return result;
    },
    {} as Record<string, number>,
  );
  return ok("Batch processed.", {
    jobs: batch,
    sent: counts.succeeded ?? 0,
    pending: counts.pending ?? 0,
    running: counts.running ?? 0,
    failed: counts.failed ?? 0,
    dead: counts.dead ?? 0,
  });
}
