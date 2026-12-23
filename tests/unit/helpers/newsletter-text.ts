import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Turns a newsletter issue (a React component) into the plain text an agent
// reads. tests/unit/newsletter-text.test.ts compares this with the stored
// copy in src/content/newsletter-text.ts, so the two cannot drift apart.

function decode(text: string) {
  return text
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** The issue's headings, paragraphs, figures, lists and photo descriptions, in order. */
export function htmlToNewsletterText(html: string) {
  const text = html
    // Decorative icons and separators.
    .replace(/<svg[\s\S]*?<\/svg>/g, "")
    .replace(/<li aria-hidden="true">[\s\S]*?<\/li>/g, "")
    // A photo becomes its description.
    .replace(/<img\b[^>]*\balt="([^"]*)"[^>]*>/g, "\n\n[Photo: $1]\n\n")
    // A link keeps its destination unless the text already says it.
    .replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_, href, label) => {
      const plain = String(label).replace(/<[^>]+>/g, "").trim();
      const target = String(href).replace(/^mailto:/, "");
      return target === plain || target === `https://${plain}`
        ? plain
        : `${plain} (${href})`;
    })
    .replace(/<h1\b[^>]*>/g, "\n\n# ")
    .replace(/<h2\b[^>]*>/g, "\n\n## ")
    .replace(/<h3\b[^>]*>/g, "\n\n### ")
    .replace(/<li\b[^>]*>/g, "\n- ")
    .replace(/<blockquote\b[^>]*>/g, "\n\n> ")
    .replace(/<dt\b[^>]*>/g, "\n- ")
    .replace(/<\/dt>/g, ": ")
    .replace(/<\/dd>\s*<dd\b[^>]*>/g, " — ")
    .replace(/<\/(h1|h2|h3|p|figcaption|blockquote|ol|ul|dl|section|aside|header|footer|figure)>/g, "\n\n")
    .replace(/<\/span>/g, " ")
    .replace(/<[^>]+>/g, "");
  return decode(text)
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function newsletterTextOf(Content: ComponentType) {
  return htmlToNewsletterText(renderToStaticMarkup(createElement(Content)));
}
