import "server-only";

import type { CommandDb } from "@/lib/commands/context";
import {
  describeInvestment,
  newestFirst,
  portfolioCycles,
  summarizePortfolio,
} from "@/lib/partner-portfolio";
import {
  loadPortfolioInvestments,
  type PortfolioPartner,
} from "@/lib/partners";

// The portfolio behind Admin → Partners → one partner, shared by the page and
// the MCP tool. The partner directory itself is `loadPartnerListings` and
// `resolvePartner` in "@/lib/partners", which both callers use directly.

/**
 * Every record of one resolved partner, newest first, with the totals and the
 * cycles that appear in it. Totals always cover the whole portfolio.
 */
export async function loadPartnerPortfolio(
  db: CommandDb,
  partner: PortfolioPartner,
) {
  const records = (await loadPortfolioInvestments(db, partner))
    .map((row) => describeInvestment(row))
    .sort(newestFirst);
  return {
    records,
    summary: summarizePortfolio(records),
    cycles: portfolioCycles(records),
  };
}
