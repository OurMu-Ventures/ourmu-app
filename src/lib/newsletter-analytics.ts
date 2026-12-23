import "server-only";

import { requireAdmin } from "@/lib/auth";
import { getNewsletterReadingReport } from "@/lib/queries/newsletter-analytics";
import { createAdminClient } from "@/lib/supabase/admin";

export type { NewsletterReader } from "@/lib/queries/newsletter-analytics";

export async function getNewsletterReadingAnalytics() {
  await requireAdmin();
  return getNewsletterReadingReport(createAdminClient());
}
