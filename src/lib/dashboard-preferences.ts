import { cookies } from "next/headers";

// Display-only preference: whether the dashboard leaves out past placements
// the partner can no longer act on. The cookie holds the profile id that
// chose it, so another partner signing in on the same browser is unaffected.
export const HIDE_PAST_INVESTMENTS_COOKIE = "ourmu_hide_past_investments";

// Browsers cap cookie lifetimes at 400 days.
export const HIDE_PAST_INVESTMENTS_MAX_AGE = 400 * 24 * 60 * 60;

export async function hidesPastInvestments(profileId: string): Promise<boolean> {
  const value = (await cookies()).get(HIDE_PAST_INVESTMENTS_COOKIE)?.value;
  return Boolean(value) && value === profileId;
}
