import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const state = vi.hoisted(() => ({ enabled: true }));
vi.mock("@/lib/env", () => ({
  getMcpEnv: () => ({
    enabled: state.enabled,
    adminGrantMaxAgeDays: 30,
    trustedRedirectHosts: [],
  }),
  getPublicEnv: () => ({
    NEXT_PUBLIC_APP_URL: "https://partners.example.test/",
    NEXT_PUBLIC_SUPABASE_URL: "https://project.supabase.test/",
  }),
}));

import {
  GET,
  OPTIONS,
} from "@/app/.well-known/oauth-protected-resource/[[...path]]/route";
import {
  mcpIssuer,
  mcpResourceMetadataUrl,
  mcpResourceUrl,
  protectedResourceMetadata,
} from "@/lib/mcp/metadata";

function call(
  handler: typeof GET,
  path: string[] | undefined,
  host = "partners.example.test",
) {
  const suffix = path?.length ? `/${path.join("/")}` : "";
  return handler(
    new Request(
      `https://${host}/.well-known/oauth-protected-resource${suffix}`,
      {
        headers: { host, "x-forwarded-host": host },
      },
    ),
    { params: Promise.resolve({ path }) },
  );
}

const DOCUMENT = {
  resource: "https://partners.example.test/api/mcp",
  authorization_servers: ["https://project.supabase.test/auth/v1"],
  bearer_methods_supported: ["header"],
  scopes_supported: ["email"],
  resource_name: "OURMU partner portal",
};

beforeEach(() => {
  state.enabled = true;
});

describe("/.well-known/oauth-protected-resource", () => {
  it.each([
    ["the root document", undefined],
    ["the document suffixed with the MCP path", ["api", "mcp"]],
  ])("serves %s, readable from a browser", async (_label, path) => {
    const response = await call(GET, path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toStrictEqual(DOCUMENT);
  });

  it("builds every URL from configuration, never from the request", async () => {
    const response = await call(GET, ["api", "mcp"], "evil.example");
    expect(await response.json()).toStrictEqual(DOCUMENT);
  });

  it("advertises only scopes Supabase Auth really has", () => {
    const supported = ["openid", "profile", "email", "phone", "offline_access"];
    for (const scope of protectedResourceMetadata().scopes_supported) {
      expect(supported).toContain(scope);
    }
    // openid needs asymmetric signing keys, so it is not offered.
    expect(protectedResourceMetadata().scopes_supported).not.toContain(
      "openid",
    );
  });

  it.each([
    [["api"]],
    [["api", "mcp", "extra"]],
    [["api", "other"]],
    [["API", "MCP"]],
  ])("has no document at %j", async (path) => {
    expect((await call(GET, path)).status).toBe(404);
  });

  it("does not exist while agent access is not deployed", async () => {
    state.enabled = false;
    expect((await call(GET, undefined)).status).toBe(404);
    expect((await call(GET, ["api", "mcp"])).status).toBe(404);
    expect((await call(OPTIONS, ["api", "mcp"])).status).toBe(404);
  });

  it("answers a browser's preflight", async () => {
    const response = await call(OPTIONS, ["api", "mcp"]);
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Methods")).toBe(
      "GET, OPTIONS",
    );
  });
});

describe("MCP URLs", () => {
  it("come out without doubled or trailing slashes", () => {
    expect(mcpResourceUrl()).toBe("https://partners.example.test/api/mcp");
    expect(mcpResourceMetadataUrl()).toBe(
      "https://partners.example.test/.well-known/oauth-protected-resource/api/mcp",
    );
    expect(mcpIssuer()).toBe("https://project.supabase.test/auth/v1");
  });
});
