import "server-only";

import { newsletterText } from "@/content/newsletter-text";
import {
  getPublishedNewsletter,
  listPublishedNewsletters,
} from "@/lib/newsletters";

// The published newsletters as data, for the MCP tools. The pages render the
// same registry (src/lib/newsletters.ts) through the newsletter components.

/** The archive as the newsletters page lists it, newest first. */
export function listNewsletterSummaries() {
  return listPublishedNewsletters().map((issue) => ({
    slug: issue.slug,
    title: issue.title,
    issue_month: issue.issueMonth,
    summary: issue.summary,
  }));
}

/** One published issue with its full text, or null when there is none. */
export function getNewsletterWithText(slug: string) {
  const issue = getPublishedNewsletter(slug);
  const text = issue ? newsletterText(issue.slug) : null;
  if (!issue || text === null) return null;
  return {
    slug: issue.slug,
    title: issue.title,
    issue_month: issue.issueMonth,
    summary: issue.summary,
    text,
  };
}
