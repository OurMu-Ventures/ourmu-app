import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));
vi.mock("@/components/ui/link-status", () => ({ LinkStatus: () => null }));

import PrivacyPage from "@/app/(public)/privacy/page";
import RiskPage from "@/app/(public)/risk-disclosure/page";
import TermsPage from "@/app/(public)/terms/page";
import { LEGAL_CONTENT_VERSION } from "@/content/legal";
import { LEGAL_DOCUMENTS, legalDocuments } from "@/content/legal-documents";

// The legal pages are the published wording. The plain-text copy an agent
// reads must say exactly the same, so this renders each page and compares.

const pages: Record<string, () => ReactElement> = {
  privacy: PrivacyPage,
  terms: TermsPage,
  "risk-disclosure": RiskPage,
};

const decode = (text: string) =>
  text
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The page's headings and paragraphs in order, without navigation chrome. */
function pageBlocks(Page: () => ReactElement) {
  const html = renderToStaticMarkup(<Page />)
    .replace(/<aside[\s\S]*?<\/aside>/g, "")
    .replace(/<p class="eyebrow">[\s\S]*?<\/p>/g, "");
  return [...html.matchAll(/<(h1|h2|p)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)].map(
    (match) => ({ tag: match[1], text: decode(match[2]) }),
  );
}

describe("legal documents as text", () => {
  it.each(LEGAL_DOCUMENTS.map((document) => [document.slug, document] as const))(
    "%s says exactly what its page says",
    (slug, document) => {
      const expected = [
        { tag: "h1", text: document.title },
        ...document.sections.flatMap((section) => [
          ...(section.heading ? [{ tag: "h2", text: section.heading }] : []),
          ...section.paragraphs.map((text) => ({ tag: "p", text })),
        ]),
      ];
      expect(pageBlocks(pages[slug])).toStrictEqual(expected);
    },
  );

  it("covers the three public legal pages with the version they show", () => {
    expect(LEGAL_DOCUMENTS.map((document) => document.path)).toStrictEqual([
      "/privacy",
      "/terms",
      "/risk-disclosure",
    ]);
    expect(legalDocuments().version).toBe(LEGAL_CONTENT_VERSION);
    for (const Page of Object.values(pages)) {
      expect(renderToStaticMarkup(<Page />)).toContain(
        `Version ${LEGAL_CONTENT_VERSION}`,
      );
    }
  });
});
