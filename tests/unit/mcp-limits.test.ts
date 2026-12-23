import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  QUEUED_EMAIL_DAILY_BUDGET,
  QUEUED_EMAIL_MONTHLY_BUDGET,
} from "@/lib/email/quota";
import * as limits from "@/lib/mcp/limits";

// Resend Free: 100 emails a day, 3,000 a month.
const PROVIDER_DAILY = 100;
const PROVIDER_MONTHLY = 3000;

describe("agent email budgets", () => {
  it("fit the provider's day beside the job queue, with room for sign-in links", () => {
    const committed =
      QUEUED_EMAIL_DAILY_BUDGET +
      limits.MCP_DIRECT_EMAILS_PER_DAY +
      limits.MCP_CODE_EMAILS_PER_DAY;
    expect(committed).toBeLessThan(PROVIDER_DAILY);
    expect(PROVIDER_DAILY - committed).toBeGreaterThanOrEqual(5);
  });

  it("fit the provider's month beside the job queue", () => {
    const committed =
      QUEUED_EMAIL_MONTHLY_BUDGET +
      limits.MCP_DIRECT_EMAILS_PER_MONTH +
      limits.MCP_CODE_EMAILS_PER_MONTH;
    expect(committed).toBeLessThan(PROVIDER_MONTHLY);
  });

  it("give one user less than everyone together", () => {
    expect(limits.MCP_DIRECT_EMAILS_PER_USER_PER_DAY).toBeLessThan(
      limits.MCP_DIRECT_EMAILS_PER_DAY,
    );
    expect(limits.MCP_CODE_EMAILS_PER_USER_PER_DAY).toBeLessThan(
      limits.MCP_CODE_EMAILS_PER_DAY,
    );
    expect(limits.MCP_DIRECT_EMAILS_PER_DAY).toBeLessThanOrEqual(
      limits.MCP_DIRECT_EMAILS_PER_MONTH,
    );
    expect(limits.MCP_CODE_EMAILS_PER_DAY).toBeLessThanOrEqual(
      limits.MCP_CODE_EMAILS_PER_MONTH,
    );
  });
});

describe("agent limits", () => {
  it("are all positive whole numbers", () => {
    for (const [name, value] of Object.entries({
      ...limits.TOOL_CALL_LIMITS,
      ...limits.CONFIRMATION_LIMITS,
    })) {
      expect(Number.isInteger(value), name).toBe(true);
      expect(value, name).toBeGreaterThan(0);
    }
  });

  it("stay inside what the database accepts", () => {
    // private.mcp_limit takes whole numbers of at most nine digits; mcp_prune
    // takes 35 to 3650 days; a tool call declares at most 50 emails.
    for (const [name, value] of Object.entries({
      ...limits.TOOL_CALL_LIMITS,
      ...limits.CONFIRMATION_LIMITS,
    })) {
      expect(value, name).toBeLessThan(1_000_000_000);
    }
    expect(limits.MCP_TOOL_EMAILS_MAX).toBe(50);
    expect(limits.MCP_RETENTION_DAYS).toBeGreaterThanOrEqual(35);
    expect(limits.MCP_RETENTION_DAYS).toBeLessThanOrEqual(3650);
  });

  it("keep an unfinished call 'in progress' longer than the route can run", () => {
    expect(limits.MCP_IN_PROGRESS_SECONDS).toBeGreaterThan(
      limits.MCP_ROUTE_MAX_DURATION_SECONDS,
    );
    expect(limits.MCP_ROUTE_MAX_DURATION_SECONDS).toBeLessThanOrEqual(300);
  });

  it("count writes inside all calls and failures inside the idempotency window", () => {
    expect(limits.MCP_WRITES_PER_HOUR).toBeLessThan(limits.MCP_CALLS_PER_HOUR);
    expect(limits.MCP_REPEATED_FAILURE_WINDOW_SECONDS).toBeLessThan(
      limits.MCP_IDEMPOTENCY_WINDOW_SECONDS,
    );
    expect(limits.MCP_CODE_FAILURES_PER_HOUR).toBeLessThanOrEqual(
      limits.MCP_CODE_FAILURES_PER_DAY,
    );
  });

  it("keep the trail longer than the 31-day email window", () => {
    expect(limits.MCP_RETENTION_DAYS).toBeGreaterThan(31);
    expect(limits.MCP_IDEMPOTENCY_WINDOW_SECONDS).toBeLessThan(
      limits.MCP_RETENTION_DAYS * 86_400,
    );
  });

  it("default to a short trusted host list in lower case", () => {
    expect(limits.MCP_TRUSTED_REDIRECT_HOSTS_DEFAULT).toContain("claude.ai");
    for (const host of limits.MCP_TRUSTED_REDIRECT_HOSTS_DEFAULT) {
      expect(host).toBe(host.toLowerCase());
    }
  });
});

describe("the database tests", () => {
  const sql = readFileSync(
    join(process.cwd(), "supabase/tests/mcp_server.test.sql"),
    "utf8",
  );
  const helper = sql.match(
    /create function pg_temp\.limits\([\s\S]*?jsonb_build_object\(([\s\S]*?)\) \|\| overrides/,
  );

  it("run with the same limits the server sends", () => {
    expect(helper).not.toBeNull();
    const pairs = [...helper![1].matchAll(/'([a-z_]+)',\s*(\d+)/g)].map(
      ([, key, value]) => [key, Number(value)] as const,
    );
    expect(Object.fromEntries(pairs)).toStrictEqual({
      ...limits.TOOL_CALL_LIMITS,
      ...limits.CONFIRMATION_LIMITS,
    });
  });
});

describe("the migration", () => {
  const migration = readFileSync(
    join(process.cwd(), "supabase/migrations/20261223140000_mcp_server.sql"),
    "utf8",
  );

  it("reads every limit the server sends, and no other", () => {
    const read = new Set(
      [...migration.matchAll(/private\.mcp_limit\(\s*p_limits,\s*'([a-z_]+)'/g)].map(
        (match) => match[1],
      ),
    );
    expect([...read].sort()).toStrictEqual(
      Object.keys({
        ...limits.TOOL_CALL_LIMITS,
        ...limits.CONFIRMATION_LIMITS,
      }).sort(),
    );
  });

  it("caps a stored result at the size the server expects", () => {
    expect(migration).toContain(String(limits.MCP_RESULT_REF_MAX_BYTES));
  });
});
