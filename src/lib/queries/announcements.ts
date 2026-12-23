import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import {
  getPartnerPortalWelcomeAudience,
  PARTNER_PORTAL_CAMPAIGN_KEY,
} from "@/lib/email-campaign";

// Reads behind Admin → Announcements, shared by the page and the MCP tools.

/**
 * The welcome campaign as the page shows it: the audience it would reach now,
 * the campaign's state, and its queued emails by status.
 */
export async function getWelcomeCampaignStatus(db: Pick<CommandDb, "from">) {
  const [audience, { data: campaign }] = await Promise.all([
    getPartnerPortalWelcomeAudience(),
    db
      .from("email_campaigns")
      .select("id,status,test_sent_at,released_at,recipient_count")
      .eq("campaign_key", PARTNER_PORTAL_CAMPAIGN_KEY)
      .maybeSingle(),
  ]);

  const { data: jobs } = campaign
    ? await db
        .from("jobs")
        .select("status")
        .eq("entity_type", "email_campaign")
        .eq("entity_id", campaign.id)
        .limit(500)
    : { data: [] };
  const statuses = (jobs ?? []).reduce(
    (counts, job) => {
      counts[job.status] = (counts[job.status] ?? 0) + 1;
      return counts;
    },
    {} as Record<string, number>,
  );
  const complete =
    campaign?.status === "released" &&
    (statuses.succeeded ?? 0) === campaign.recipient_count &&
    (statuses.pending ?? 0) === 0 &&
    (statuses.running ?? 0) === 0 &&
    (statuses.failed ?? 0) === 0 &&
    (statuses.dead ?? 0) === 0;
  return { audience, campaign, statuses, complete };
}
