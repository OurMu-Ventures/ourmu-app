import { cookies } from "next/headers";

// Display-only preference: whether the dashboard leaves out past placements
// the partner can no longer act on. Each partner gets their own cookie, so
// partners sharing a browser keep separate choices.
const HIDE_PAST_INVESTMENTS_COOKIE_PREFIX = "ourmu_hide_past_investments_";

// Browsers cap cookie lifetimes at 400 days.
export const HIDE_PAST_INVESTMENTS_MAX_AGE = 400 * 24 * 60 * 60;

export function hidePastInvestmentsCookie(profileId: string): string {
  return `${HIDE_PAST_INVESTMENTS_COOKIE_PREFIX}${profileId}`;
}

export async function hidesPastInvestments(profileId: string): Promise<boolean> {
  return (await cookies()).get(hidePastInvestmentsCookie(profileId))?.value === "1";
}
