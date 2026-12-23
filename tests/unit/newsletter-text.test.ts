import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { newsletterText } from "@/content/newsletter-text";
import { listPublishedNewsletters } from "@/lib/newsletters";
import {
  getNewsletterWithText,
  listNewsletterSummaries,
} from "@/lib/queries/newsletters";

import { htmlToNewsletterText, newsletterTextOf } from "./helpers/newsletter-text";

// The issue components are the published wording. The plain-text copy an
// agent reads must say exactly the same, so this renders each issue and
// compares. When it fails after an edit, or for a new issue, the expected
// text in the failure message is what src/content/newsletter-text.ts needs.

describe("newsletters as text", () => {
  const issues = listPublishedNewsletters();

  it.each(issues.map((issue) => [issue.slug, issue] as const))(
    "%s says exactly what its page says",
    (slug, issue) => {
      expect(newsletterText(slug)).toBe(newsletterTextOf(issue.Content));
    },
  );

  it("keeps headings, figures, lists, quotations and photo descriptions", () => {
    expect(
      htmlToNewsletterText(
        '<article><h1 class="t">Title &amp; more</h1><section><h2><svg><path d="x"/></svg>Numbers</h2>' +
          '<dl><div><dt>Fish</dt><dd>65 kg</dd><dd>Jan</dd></div><div><dt>Revenue</dt><dd>UGX 5M</dd></div></dl>' +
          '<ol><li>Feed</li><li aria-hidden="true"><svg></svg></li><li>Harvest</li></ol>' +
          '<figure><img alt="A lake." src="/a.webp"/><figcaption>The lake</figcaption></figure>' +
          "<blockquote>“Make it count”</blockquote>" +
          '<p>Write to <a href="mailto:a@b.org">a@b.org</a> or <a href="/dashboard">open the overview</a>.</p></section></article>',
      ),
    ).toBe(
      [
        "# Title & more",
        "## Numbers",
        "- Fish: 65 kg — Jan\n- Revenue: UGX 5M",
        "- Feed\n- Harvest",
        "[Photo: A lake.]",
        "The lake",
        "> “Make it count”",
        "Write to a@b.org or open the overview (/dashboard).",
      ].join("\n\n"),
    );
  });

  it("lists the archive as the newsletters page does, newest first, without the component", () => {
    const summaries = listNewsletterSummaries();
    expect(summaries.map((item) => item.slug)).toStrictEqual(
      issues.map((issue) => issue.slug),
    );
    expect(Object.keys(summaries[0]).sort()).toStrictEqual([
      "issue_month",
      "slug",
      "summary",
      "title",
    ]);
  });

  it("returns an issue with its text, and nothing for an unknown or unpublished slug", () => {
    const issue = getNewsletterWithText("october-2026");
    expect(issue?.title).toBe("Partner Update — October 2026");
    expect(issue?.text).toContain("# Partner Update — October 2026");
    expect(issue?.text).toContain("UGX 544.2M");
    expect(issue?.text).not.toMatch(/<[a-z]/);
    expect(getNewsletterWithText("no-such-issue")).toBeNull();
    expect(getNewsletterWithText("__proto__")).toBeNull();
    expect(newsletterText("constructor")).toBeNull();
  });
});
