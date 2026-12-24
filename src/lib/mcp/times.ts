// Times in tool answers. The database and `toISOString()` give UTC; an agent
// that reads only the date part of a UTC time is a day early for anything
// between midnight and 03:00 in Kampala, which includes every cycle's opening.

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000; // Uganda keeps UTC+3 all year.

// A whole string that is a full timestamp with a zone. Date-only values are
// calendar days, and a time without a zone names no instant: both stay as is.
const TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * The same instant at +03:00, e.g. "2026-12-20T21:00:00+00:00" becomes
 * "2026-12-21T00:00:00+03:00". Fractions of a second are kept as given,
 * unless they are zero. Any other text is returned unchanged.
 */
export function eatTimestamp(value: string): string {
  const match = TIMESTAMP.exec(value);
  if (!match) return value;
  const [, day, time, fraction = "", zone] = match;
  const digits = zone.replace(/\D/g, "").padEnd(4, "0");
  const offset =
    zone === "Z" ? zone : `${zone[0]}${digits.slice(0, 2)}:${digits.slice(2)}`;
  const instant = Date.parse(`${day}T${time}${offset}`);
  if (Number.isNaN(instant)) return value;
  const local = new Date(instant + EAT_OFFSET_MS).toISOString().slice(0, 19);
  return `${local}${/[1-9]/.test(fraction) ? fraction : ""}+03:00`;
}

/** A JSON value with every timestamp in it, at any depth, at +03:00. */
export function withEatTimes<T>(value: T): T {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "string" ? eatTimestamp(item) : item,
    ),
  ) as T;
}
