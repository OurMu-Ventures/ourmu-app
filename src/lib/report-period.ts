import { kampalaDate } from "@/lib/actual-returns";

type Query = Record<string, string | string[] | undefined>;
const dayMs = 86_400_000;
// Older than any record; keeps comparison dates inside four-digit years.
const EARLIEST = "2000-01-01";

function shift(day: string, days: number) {
  return new Date(Date.parse(day) + days * dayMs).toISOString().slice(0, 10);
}

function validDay(day: unknown): day is string {
  if (typeof day !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day))
    return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day);
}

// Calendar months counted from year 0, so month arithmetic is plain addition.
function monthIndex(day: string) {
  return Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1;
}

function monthStart(index: number) {
  const year = String(Math.floor(index / 12)).padStart(4, "0");
  return `${year}-${String((index % 12) + 1).padStart(2, "0")}-01`;
}

function monthEnd(index: number) {
  return shift(monthStart(index + 1), -1);
}

// The same day a number of months earlier. Days the earlier month lacks
// (30 February) fall back to its last day. Month ends stay month ends, so
// 30 November compares with 31 October and February 2025 with February
// 2024 in full, unless sameDate asks for the same calendar date (year to
// date through 28 February 2025 compares through 28 February 2024).
function monthsBefore(day: string, months: number, sameDate = false) {
  const index = monthIndex(day);
  const end = monthEnd(index - months);
  const candidate = end.slice(0, 8) + day.slice(8);
  const keepMonthEnd = !sameDate && day === monthEnd(index);
  return keepMonthEnd || candidate > end ? end : candidate;
}

// The period a selection is compared with. Selections that start on the 1st
// are calendar periods, so they compare with the same calendar span earlier:
// month to date with the same days of the month before, whole months and
// quarters with the ones before, and anything from 1 January with the same
// dates a year earlier. Other selections compare with the days just before.
function previousPeriod(from: string, to: string) {
  if (from.endsWith("-01")) {
    const span = monthIndex(to) - monthIndex(from) + 1;
    const yearToDate = from.endsWith("-01-01") && span > 1 && span <= 12;
    const months = yearToDate ? 12 : span;
    return {
      previousFrom: monthsBefore(from, months),
      previousTo: monthsBefore(to, months, yearToDate),
    };
  }
  const days = (Date.parse(to) - Date.parse(from)) / dayMs + 1;
  return { previousFrom: shift(from, -days), previousTo: shift(from, -1) };
}

export function reportPeriod(query: Query, today = kampalaDate()) {
  const thisMonth = today.slice(0, 7) + "-01";
  const lastMonthEnd = shift(thisMonth, -1);
  const presets = [
    { label: "Month to date", from: thisMonth, to: today },
    {
      label: "Last month",
      from: lastMonthEnd.slice(0, 7) + "-01",
      to: lastMonthEnd,
    },
    { label: "Year to date", from: today.slice(0, 4) + "-01-01", to: today },
  ];
  const custom = query.from !== undefined || query.to !== undefined;
  const valid =
    validDay(query.from) &&
    validDay(query.to) &&
    query.from >= EARLIEST &&
    query.from <= query.to &&
    query.to <= today;
  const from = valid ? (query.from as string) : thisMonth;
  const to = valid ? (query.to as string) : today;
  return {
    from,
    to,
    today,
    presets,
    ...previousPeriod(from, to),
    invalid: custom && !valid,
  };
}

// The first day the report needs records from: the comparison period, or
// the start of the 12-month trend and the month before it, if earlier.
export function reportSince(period: { previousFrom: string; today: string }) {
  const trendStart = recentMonths(13, period.today)[0].from;
  return period.previousFrom < trendStart ? period.previousFrom : trendStart;
}

// The most recent calendar months, oldest first. The month containing today
// is still under way, even on its last day, so it is marked partial.
export function recentMonths(count: number, today = kampalaDate()) {
  const current = monthIndex(today);
  return Array.from({ length: count }, (_, i) => {
    const index = current - count + 1 + i;
    const end = monthEnd(index);
    return {
      from: monthStart(index),
      to: end > today ? today : end,
      partial: end >= today,
    };
  });
}

// Kampala has no daylight saving, so a calendar day is a fixed UTC+3 window.
export function dateBounds(from: string, to: string) {
  return {
    start: from + "T00:00:00+03:00",
    end: shift(to, 1) + "T00:00:00+03:00",
  };
}

// The Kampala calendar day of an instant.
export function kampalaDay(time: number) {
  return new Date(time + 3 * 3_600_000).toISOString().slice(0, 10);
}
