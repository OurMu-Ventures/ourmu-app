import { describe, expect, it } from "vitest";

import { eatTimestamp, withEatTimes } from "@/lib/mcp/times";

describe("eatTimestamp()", () => {
  it.each([
    ["2026-12-20T21:00:00+00:00", "2026-12-21T00:00:00+03:00"],
    ["2027-01-20T20:59:59.999+00:00", "2027-01-20T23:59:59.999+03:00"],
    ["2026-12-31T23:30:00.000Z", "2027-01-01T02:30:00+03:00"],
    ["2026-11-02 09:15:30+00", "2026-11-02T12:15:30+03:00"],
    ["2026-10-01T00:00:00+03:00", "2026-10-01T00:00:00+03:00"],
    ["2026-10-01T00:00:00-0530", "2026-10-01T08:30:00+03:00"],
  ])("states %s as %s", (stored, shown) => {
    expect(eatTimestamp(stored)).toBe(shown);
  });

  it("keeps the database's microseconds", () => {
    expect(eatTimestamp("2026-11-02T09:15:30.123456+00:00")).toBe(
      "2026-11-02T12:15:30.123456+03:00",
    );
  });

  it.each([
    "2026-12-31",
    "2026-12-31T10:00:00",
    "2026-13-45T10:00:00Z",
    "Posted 2026-12-31T10:00:00Z",
    "",
  ])("leaves %j alone", (value) => {
    expect(eatTimestamp(value)).toBe(value);
  });
});

describe("withEatTimes()", () => {
  it("converts at any depth, changes nothing else and leaves the input alone", () => {
    const input = {
      items: [{ created_at: "2026-12-20T21:00:00Z", day: "2026-12-20", n: 1 }],
      none: null,
    };
    expect(withEatTimes(input)).toStrictEqual({
      items: [
        { created_at: "2026-12-21T00:00:00+03:00", day: "2026-12-20", n: 1 },
      ],
      none: null,
    });
    expect(input.items[0].created_at).toBe("2026-12-20T21:00:00Z");
  });
});
