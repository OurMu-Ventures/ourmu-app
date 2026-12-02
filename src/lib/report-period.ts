import { kampalaDate } from "@/lib/actual-returns";

type Query = Record<string, string | string[] | undefined>;
const dayMs = 86_400_000;

function shift(day: string, days: number) {
  return new Date(Date.parse(day) + days * dayMs).toISOString().slice(0, 10);
}

function validDay(day: unknown): day is string {
  if (typeof day !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(day))
    return false;
  const time = Date.parse(day);
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(day);
}

export function reportPeriod(query: Query, today = kampalaDate()) {
  const monthStart = today.slice(0, 7) + "-01";
  const lastMonthEnd = shift(monthStart, -1);
  const presets = [
    { label: "Month to date", from: monthStart, to: today },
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
    query.from <= query.to &&
    query.to <= today;
  const from = valid ? (query.from as string) : monthStart;
  const to = valid ? (query.to as string) : today;
  const previousTo = shift(from, -1);
  const days = (Date.parse(to) - Date.parse(from)) / dayMs + 1;
  const fullMonth =
    from.endsWith("-01") &&
    from.slice(0, 7) === to.slice(0, 7) &&
    shift(to, 1).endsWith("-01");
  const previousFrom = fullMonth
    ? previousTo.slice(0, 7) + "-01"
    : shift(from, -days);
  return {
    from,
    to,
    today,
    presets,
    previousFrom,
    previousTo,
    invalid: custom && !valid,
  };
}

export function dateBounds(from: string, to: string) {
  return {
    start: from + "T00:00:00+03:00",
    end: shift(to, 1) + "T00:00:00+03:00",
  };
}
