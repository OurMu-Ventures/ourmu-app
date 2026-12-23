import { describe, expect, it } from "vitest";

import { MCP_CALLS_PER_HOUR, MCP_WRITES_PER_HOUR } from "@/lib/mcp/limits";
import {
  NEAR_LIMIT_SHARE,
  RECENT_REFUSAL_HOURS,
  grantLimitStatus,
  refusalLabel,
} from "@/lib/mcp/usage";

const NOW = Date.parse("2026-12-23T12:00:00Z");
const quiet = { callsLastHour: 0, writesLastHour: 0, lastRefusedAt: null };

describe("grantLimitStatus", () => {
  it("is quiet for an idle connection", () => {
    expect(grantLimitStatus(quiet, NOW)).toEqual({
      nearLimit: false,
      refusedRecently: false,
    });
  });

  it("flags calls from 80% of the hourly limit", () => {
    const edge = MCP_CALLS_PER_HOUR * NEAR_LIMIT_SHARE;
    expect(
      grantLimitStatus({ ...quiet, callsLastHour: edge - 1 }, NOW).nearLimit,
    ).toBe(false);
    expect(
      grantLimitStatus({ ...quiet, callsLastHour: edge }, NOW).nearLimit,
    ).toBe(true);
  });

  it("flags changes from 80% of the hourly limit", () => {
    const edge = MCP_WRITES_PER_HOUR * NEAR_LIMIT_SHARE;
    expect(
      grantLimitStatus({ ...quiet, writesLastHour: edge - 1 }, NOW).nearLimit,
    ).toBe(false);
    expect(
      grantLimitStatus({ ...quiet, writesLastHour: edge }, NOW).nearLimit,
    ).toBe(true);
  });

  it("keeps a refusal in view for 24 hours", () => {
    const hour = 60 * 60 * 1000;
    const at = (ms: number) => ({
      ...quiet,
      lastRefusedAt: new Date(ms).toISOString(),
    });
    expect(grantLimitStatus(at(NOW - hour), NOW).refusedRecently).toBe(true);
    expect(
      grantLimitStatus(at(NOW - RECENT_REFUSAL_HOURS * hour), NOW)
        .refusedRecently,
    ).toBe(true);
    expect(
      grantLimitStatus(at(NOW - RECENT_REFUSAL_HOURS * hour - 1000), NOW)
        .refusedRecently,
    ).toBe(false);
  });

  it("ignores a refusal time it cannot read", () => {
    expect(
      grantLimitStatus({ ...quiet, lastRefusedAt: "not a date" }, NOW)
        .refusedRecently,
    ).toBe(false);
  });
});

describe("refusalLabel", () => {
  it("puts the limit codes in plain words", () => {
    expect(refusalLabel("rate_limited_calls")).toBe(
      "Too many calls in an hour",
    );
    expect(refusalLabel("rate_limited_writes")).toBe(
      "Too many changes in an hour",
    );
    expect(refusalLabel("email_budget_month")).toBe("Email allowance used up");
    expect(refusalLabel("code_budget_user_day")).toBe(
      "Confirmation-code allowance used up",
    );
    expect(refusalLabel("confirmation_locked")).toBe(
      "Too many wrong confirmation codes",
    );
  });

  it("shows an unknown code as it is, and nothing for none", () => {
    expect(refusalLabel("something_new")).toBe("something_new");
    expect(refusalLabel(null)).toBe("");
  });
});
