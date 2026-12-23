import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ getCurrentProfile: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/jobs", () => ({ processDueJobs: vi.fn() }));

import { POST } from "@/app/api/admin/announcements/welcome/process/route";
import { getCurrentProfile } from "@/lib/auth";
import { processDueJobs } from "@/lib/jobs";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

import { recordingDb } from "./helpers/mcp-session";

// Pins what the announcements page relies on from this route, which is now a
// thin wrapper over processWelcomeCampaignBatch.

const URL_ = "https://portal.example/api/admin/announcements/welcome/process";
const request = (origin: string | null = "https://portal.example") =>
  new Request(URL_, {
    method: "POST",
    headers: origin ? { origin } : {},
  });

function signIn(level: "aal1" | "aal2" = "aal2") {
  vi.mocked(getCurrentProfile).mockResolvedValue({
    id: "admin-1",
    role: "admin",
    access_status: "active",
  } as Awaited<ReturnType<typeof getCurrentProfile>>);
  vi.mocked(createClient).mockResolvedValue({
    auth: {
      mfa: {
        getAuthenticatorAssuranceLevel: async () => ({
          data: { currentLevel: level },
        }),
      },
    },
  } as unknown as Awaited<ReturnType<typeof createClient>>);
}

function useDb(answer: Parameters<typeof recordingDb>[0]) {
  const recorded = recordingDb(answer);
  vi.mocked(createAdminClient).mockReturnValue(
    recorded.db as unknown as ReturnType<typeof createAdminClient>,
  );
  return recorded;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCurrentProfile).mockResolvedValue(null);
});

describe("POST /api/admin/announcements/welcome/process", () => {
  it("refuses another origin before looking at the session", async () => {
    for (const origin of [null, "https://evil.example", "not a url"]) {
      const response = await POST(request(origin));
      expect(response.status).toBe(403);
      expect(await response.json()).toStrictEqual({
        ok: false,
        error: "Same-origin request required.",
      });
    }
    expect(getCurrentProfile).not.toHaveBeenCalled();
  });

  it("needs an active administrator with a two-factor session", async () => {
    let response = await POST(request());
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe(
      "An active admin session is required.",
    );
    signIn("aal1");
    response = await POST(request());
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(
      "A current admin MFA session is required.",
    );
    expect(createAdminClient).not.toHaveBeenCalled();
    expect(processDueJobs).not.toHaveBeenCalled();
  });

  it("answers 409 until the campaign is released", async () => {
    signIn();
    useDb(() => ({ data: { id: "campaign-1", status: "test_sent" } }));
    const response = await POST(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toStrictEqual({
      ok: false,
      error: "The campaign has not been released.",
    });
    expect(processDueJobs).not.toHaveBeenCalled();
  });

  it("sends one batch of ten for the campaign and reports the counts, uncached", async () => {
    signIn();
    const batch = { processed: 2, succeeded: 2, failed: 0 };
    vi.mocked(processDueJobs).mockResolvedValue(
      batch as Awaited<ReturnType<typeof processDueJobs>>,
    );
    const { queries } = useDb((query) =>
      "table" in query && query.table === "email_campaigns"
        ? { data: { id: "campaign-1", status: "released" } }
        : {
            data: [
              { status: "succeeded" },
              { status: "succeeded" },
              { status: "pending" },
              { status: "dead" },
            ],
            error: null,
          },
    );
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toStrictEqual({
      ok: true,
      jobs: batch,
      sent: 2,
      pending: 1,
      running: 0,
      failed: 0,
      dead: 1,
    });
    expect(createAdminClient).toHaveBeenCalledTimes(1);
    expect(processDueJobs).toHaveBeenCalledWith(10, "campaign-1");
    expect(queries[0].calls).toContainEqual({
      method: "eq",
      args: ["campaign_key", "partner_portal_welcome_2026"],
    });
    expect(queries[1].calls).toStrictEqual([
      { method: "select", args: ["status"] },
      { method: "eq", args: ["entity_type", "email_campaign"] },
      { method: "eq", args: ["entity_id", "campaign-1"] },
      { method: "limit", args: [500] },
    ]);
  });

  it("answers 500 when the counts cannot be read after the batch", async () => {
    signIn();
    vi.mocked(processDueJobs).mockResolvedValue(
      {} as Awaited<ReturnType<typeof processDueJobs>>,
    );
    useDb((query) =>
      "table" in query && query.table === "email_campaigns"
        ? { data: { id: "campaign-1", status: "released" } }
        : { data: null, error: { message: "x" } },
    );
    const response = await POST(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toStrictEqual({
      ok: false,
      error: "Campaign status could not be read.",
    });
  });
});
