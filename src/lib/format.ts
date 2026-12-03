export function ugx(value: number | string | bigint) {
  return `UGX ${Number(value).toLocaleString("en-UG", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
export function units(value: number | string) {
  return Number(value).toLocaleString("en-UG", {
    minimumFractionDigits: 6,
    maximumFractionDigits: 6,
  });
}
// A whole-number count with thousands grouping, e.g. 12500 → "12,500".
export function count(value: number) {
  return value.toLocaleString("en-UG", { maximumFractionDigits: 0 });
}
// Summary tiles: unit counts cut to at most two decimals. They round down,
// so a nearly full cycle never reads as full. Ledgers keep the exact
// six-decimal units() above.
export function unitsSummary(value: number | string) {
  return (Math.floor(Number(value) * 100) / 100).toLocaleString("en-UG", {
    maximumFractionDigits: 2,
  });
}
// Limits stated in whole shillings, e.g. "UGX 125,000".
export function ugxWhole(value: number | string | bigint) {
  return `UGX ${Number(value).toLocaleString("en-UG", { maximumFractionDigits: 0 })}`;
}
// PostgreSQL `date` values (YYYY-MM-DD) are calendar days, not instants.
// Returns UTC midnight of the day, to format with timeZone "UTC" so the day
// cannot shift with the runtime zone; NaN for days that do not exist (e.g.
// 2026-02-30); null when the value is not date-only.
function parseDateOnly(value: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const time = Date.UTC(year, month - 1, day);
  const check = new Date(time);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return NaN;
  }
  return time;
}
// Day, month and year, e.g. "31 Dec 2026". Date-only values show their
// calendar day on any runtime timezone; timestamps show their Africa/Kampala
// day. Invalid input, including impossible days, throws RangeError.
export function date(value: string) {
  const day = parseDateOnly(value.trim());
  if (day !== null) {
    return new Intl.DateTimeFormat("en-UG", {
      dateStyle: "medium",
      timeZone: "UTC",
    }).format(day);
  }
  return new Intl.DateTimeFormat("en-UG", {
    dateStyle: "medium",
    timeZone: "Africa/Kampala",
  }).format(new Date(value));
}
// Day, month, year and time of a timestamp in Africa/Kampala, e.g.
// "1 Jan 2027, 00:30". The explicit zone keeps server rendering (UTC on
// Vercel) and browser hydration identical.
export function dateTime(value: string) {
  return new Intl.DateTimeFormat("en-UG", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Africa/Kampala",
  }).format(new Date(value));
}

// Basis points (e.g. 3000) to a plain percentage number (e.g. 30).
// Stored cycle rates are authoritative; never hardcode the percentage.
export function bpsToPercent(bps: number | string): number {
  return Number(bps) / 100;
}

// A ratio as a percentage, e.g. 0.125 → "12.5%". Signed adds a leading + or
// − so a change reads with its direction.
export function percent(ratio: number, signed = false) {
  return ratio.toLocaleString("en-UG", {
    style: "percent",
    maximumFractionDigits: 1,
    signDisplay: signed ? "exceptZero" : "auto",
  });
}

// The month of a date-only value, e.g. "Dec 2026".
export function monthYear(day: string) {
  return new Intl.DateTimeFormat("en-UG", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(day + "T00:00:00Z"));
}

// A stored enum value as a sentence-case label, e.g. "legacy_import" →
// "Legacy import". Use a dedicated label map where one exists.
export function enumLabel(value: string) {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}
