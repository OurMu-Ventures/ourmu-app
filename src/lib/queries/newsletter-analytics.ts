import "server-only";

import { z } from "zod";

import type { CommandDb } from "@/lib/commands/context";
import { listPublishedNewsletters } from "@/lib/newsletters";

// The newsletter reading report on the administrator's overview page, shared
// by the page (through src/lib/newsletter-analytics.ts, which checks the
// administrator first) and the MCP tool.

const rowSchema = z.object({
  newsletter_slug: z.string(),
  partner_id: z.uuid(),
  legal_name: z.string(),
  opens: z.number().int().nonnegative(),
  first_opened_at: z.string().nullable(),
  last_opened_at: z.string().nullable(),
  reached_end_at: z.string().nullable(),
});
export type NewsletterReader = z.infer<typeof rowSchema>;

/**
 * Per published issue: how many current active partners there are, how many
 * opened it, and each partner's reading status. Null when it cannot be read.
 */
export async function getNewsletterReadingReport(db: Pick<CommandDb, "rpc">) {
  const issues = listPublishedNewsletters();
  const { data, error } = await db.rpc("newsletter_reading_report", {
    p_slugs: issues.map((issue) => issue.slug),
  });
  const parsed = z.array(rowSchema).safeParse(data);
  if (error || !parsed.success) return null;
  return issues.map((issue) => {
    const partners = parsed.data.filter((row) => row.newsletter_slug === issue.slug);
    const readers = partners.filter((row) => row.opens > 0).length;
    return {
      slug: issue.slug,
      title: issue.title,
      audience: partners.length,
      readers,
      opens: partners.reduce((sum, row) => sum + row.opens, 0),
      reachedEnd: partners.filter((row) => row.reached_end_at !== null).length,
      partners,
    };
  });
}
