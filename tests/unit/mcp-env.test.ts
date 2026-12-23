import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { getMcpEnv } from "@/lib/env";

const DEFAULT_HOSTS = ["claude.ai", "claude.com", "chatgpt.com", "localhost", "127.0.0.1"];

afterEach(() => {
  vi.unstubAllEnvs();
});

function stub(values: Record<string, string | undefined>) {
  for (const name of [
    "MCP_ENABLED",
    "MCP_ADMIN_GRANT_MAX_AGE_DAYS",
    "MCP_TRUSTED_REDIRECT_HOSTS",
  ]) {
    vi.stubEnv(name, values[name]);
  }
}

describe("getMcpEnv()", () => {
  it("is off with defaults when nothing is set", () => {
    stub({});
    expect(getMcpEnv()).toStrictEqual({
      enabled: false,
      adminGrantMaxAgeDays: 30,
      trustedRedirectHosts: DEFAULT_HOSTS,
    });
  });

  it("is on only for the exact value true", () => {
    for (const value of ["TRUE", "1", "yes", " true", "false", ""]) {
      stub({ MCP_ENABLED: value });
      expect(getMcpEnv().enabled, JSON.stringify(value)).toBe(false);
    }
    stub({ MCP_ENABLED: "true" });
    expect(getMcpEnv().enabled).toBe(true);
  });

  it("reads a whole number of days from 1 to 365, else the default", () => {
    for (const [value, expected] of [
      ["1", 1],
      ["7", 7],
      ["365", 365],
      ["0", 30],
      ["366", 30],
      ["-5", 30],
      ["7.5", 30],
      ["soon", 30],
      ["", 30],
    ] as const) {
      stub({ MCP_ADMIN_GRANT_MAX_AGE_DAYS: value });
      expect(getMcpEnv().adminGrantMaxAgeDays, value).toBe(expected);
    }
  });

  it("reads a comma list of hosts, tidied", () => {
    stub({ MCP_TRUSTED_REDIRECT_HOSTS: " Claude.ai, example.org ,claude.ai,," });
    expect(getMcpEnv().trustedRedirectHosts).toStrictEqual(["claude.ai", "example.org"]);
  });

  it("drops entries that are not host names and falls back when none is left", () => {
    stub({
      MCP_TRUSTED_REDIRECT_HOSTS: "https://claude.ai, *.example.org, example.org/path, ok.example",
    });
    expect(getMcpEnv().trustedRedirectHosts).toStrictEqual(["ok.example"]);
    stub({ MCP_TRUSTED_REDIRECT_HOSTS: "https://claude.ai, *" });
    expect(getMcpEnv().trustedRedirectHosts).toStrictEqual(DEFAULT_HOSTS);
  });

  it("returns a fresh list each time", () => {
    stub({});
    const first = getMcpEnv().trustedRedirectHosts;
    first.push("changed.example");
    expect(getMcpEnv().trustedRedirectHosts).toStrictEqual(DEFAULT_HOSTS);
  });
});
