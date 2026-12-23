import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/mcp/store", () => ({
  listGrants: vi.fn(),
  revokeGrants: vi.fn(),
}));
// Link tokens are looked up by fingerprint; the real one needs the server key.
vi.mock("@/lib/security/crypto", async (original) => ({
  ...(await original<typeof import("@/lib/security/crypto")>()),
  fingerprintRequestValue: (context: string, value: string) =>
    Buffer.from(`${context}:${value}`),
}));

import { z } from "zod";

import { ok } from "@/lib/commands/result";
import { listGrants } from "@/lib/mcp/store";
import { defineTool } from "@/lib/mcp/tool";
import { defineToolMeta } from "@/lib/mcp/types";
import { ALL_TOOL_META } from "@/lib/mcp/tools/meta";
import { toolNamed } from "@/lib/mcp/tools/registry";

import {
  expectPartnerIsolation,
  OTHER_MARKER,
  OTHER_PARTNER_ID,
  PARTNER_ID,
  type IsolationCase,
} from "./helpers/mcp-partner-isolation";
import { partnerInvestingIsolationCases } from "./helpers/partner-investing-isolation-cases";
import { CLIENT_ID, testContext } from "./helpers/mcp-session";

// One case per partner read tool that reads the database. Area engineers add
// theirs here; the last test fails while a partner read tool has no case and
// no stated reason.

const ownAccount = "11111111-1111-4111-8111-111111111111";
const otherAccount = "22222222-2222-4222-8222-222222222222";

const cases: IsolationCase[] = [
  {
    tool: "partner_list_investment_accounts",
    tables: {
      investment_accounts: [
        {
          id: ownAccount,
          investor_id: PARTNER_ID,
          name: "Main Account",
          is_default: true,
          archived_at: null,
        },
        {
          id: otherAccount,
          investor_id: OTHER_PARTNER_ID,
          name: OTHER_MARKER,
          is_default: true,
          archived_at: null,
        },
      ],
    },
    inputs: [{}],
  },
  {
    tool: "partner_get_profile",
    tables: {
      next_of_kin: [
        { user_id: PARTNER_ID, legal_name: "Own Kin" },
        { user_id: OTHER_PARTNER_ID, legal_name: OTHER_MARKER },
      ],
      account_emails: [
        {
          id: ownAccount,
          user_id: PARTNER_ID,
          email: "own@example.com",
          is_primary: true,
          verified_at: "2026-01-01T00:00:00Z",
        },
        {
          id: otherAccount,
          user_id: OTHER_PARTNER_ID,
          email: `${OTHER_MARKER}@example.com`,
          is_primary: true,
          verified_at: "2026-01-01T00:00:00Z",
        },
      ],
      primary_email_change_requests: [
        {
          user_id: OTHER_PARTNER_ID,
          new_email: `${OTHER_MARKER}@example.com`,
          mode: "new_address",
          expires_at: null,
          finalized_at: null,
        },
        {
          user_id: PARTNER_ID,
          new_email: "next@example.com",
          mode: "new_address",
          expires_at: null,
          finalized_at: null,
        },
      ],
      maturity_reinvest_authorizations: [
        {
          id: otherAccount,
          investor_id: OTHER_PARTNER_ID,
          scope: "all_portal",
          authorized_at: "2026-01-01T00:00:00Z",
          revoked_at: null,
          agreement_versions: { version: "1", title: OTHER_MARKER },
        },
        {
          id: ownAccount,
          investor_id: PARTNER_ID,
          scope: "all_portal",
          authorized_at: "2026-01-01T00:00:00Z",
          revoked_at: null,
          agreement_versions: { version: "1", title: "Own terms" },
        },
      ],
      // Published terms are the same for everyone (offered to a caller with
      // no live authorization). An unpublished draft must never be listed.
      agreement_versions: [
        {
          id: ownAccount,
          version: "1",
          title: "Published terms",
          is_legally_approved: true,
          published_at: "2026-01-01T00:00:00Z",
        },
        {
          id: otherAccount,
          version: "2",
          title: OTHER_MARKER,
          is_legally_approved: false,
          published_at: null,
        },
      ],
    },
    inputs: [{}],
  },
  {
    // A confirmation link is found by its token alone. Holding another
    // partner's token must reveal nothing about their request.
    tool: "partner_get_primary_email_change",
    tables: {
      primary_email_change_requests: [
        {
          token_hash: linkTokenHash("own-token"),
          user_id: PARTNER_ID,
          new_email: `${ownAccount}@example.com`,
          mode: "new_address",
          expires_at: null,
          finalized_at: null,
        },
        {
          token_hash: linkTokenHash("other-token"),
          user_id: OTHER_PARTNER_ID,
          new_email: `${OTHER_MARKER}@example.com`,
          mode: "new_address",
          expires_at: null,
          finalized_at: null,
        },
      ],
    },
    inputs: [{ token: "own-token" }, { token: "other-token" }],
  },
  ...partnerInvestingIsolationCases,
];

/** Partner read tools that read no per-person rows from a table, and why. */
const noDatabaseRows: Record<string, string> = {
  partner_legal_documents_get: "returns the same public legal text to everyone",
  partner_list_newsletters:
    "lists the issues from the static registry; the same list for every partner",
  partner_get_newsletter:
    "returns an issue's stored text; the same text for every partner",
  partner_agent_grants_list:
    "reads through mcp_list_grants with the caller's id; covered by its own test below",
};

describe("partner tools never return another person's rows", () => {
  it.each(cases.map((testCase) => [testCase.tool, testCase] as const))(
    "%s",
    async (_, testCase) => {
      const answers = await expectPartnerIsolation(testCase);
      // The caller's own rows do come back: the tool is not simply empty.
      expect(answers.some((answer) => answer.ok)).toBe(true);
      expect(JSON.stringify(answers)).toContain(ownAccount);
    },
  );

  it("partner_agent_grants_list asks only for the caller's grants and drops anything else", async () => {
    vi.mocked(listGrants).mockResolvedValue([
      grant({ userId: PARTNER_ID, clientId: CLIENT_ID, clientName: "Mine" }),
      grant({ userId: OTHER_PARTNER_ID, clientName: OTHER_MARKER }),
    ]);
    const tool = toolNamed("partner_agent_grants_list")!;
    const result = await tool.handler(
      testContext("partner"),
      {},
      {
        requestId: "r",
        tool: tool.meta.name,
        confirmed: false,
        linkRequestId: () => {},
      },
    );
    expect(vi.mocked(listGrants).mock.calls[0][0]).toStrictEqual({
      userId: PARTNER_ID,
    });
    expect(JSON.stringify(result)).not.toContain(OTHER_MARKER);
    expect(result).toMatchObject({
      ok: true,
      data: { agents: [{ name: "Mine", client_id: CLIENT_ID, current: true }] },
    });
  });

  it("the check fails for a tool that forgets the owner filter", async () => {
    const leaky = defineTool(
      defineToolMeta({
        name: "partner_leaky_list",
        role: "partner",
        kind: "read",
        critical: false,
        emailCount: 0,
        title: "Leaky",
        description: "Reads accounts without an owner filter.",
        inputSchema: z.object({}),
      }),
      {
        handler: async (ctx) => {
          const { data } = await ctx.db
            .from("investment_accounts")
            .select("id,name")
            .order("created_at");
          return ok("Rows.", { accounts: data });
        },
      },
    );
    await expect(
      expectPartnerIsolation({
        ...cases[0],
        tool: "partner_leaky_list",
        definition: leaky,
      }),
    ).rejects.toThrow(/partner_leaky_list/);
  });

  it("every partner read tool has an isolation case or a stated reason", () => {
    const covered = new Set([
      ...cases.map((testCase) => testCase.tool),
      ...Object.keys(noDatabaseRows),
    ]);
    const missing = ALL_TOOL_META.filter(
      (meta) => meta.role === "partner" && meta.kind === "read",
    )
      .map((meta) => meta.name)
      .filter((name) => !covered.has(name));
    expect(missing).toStrictEqual([]);
  });
});

/** What the mocked fingerprint above stores for a link token. */
function linkTokenHash(token: string) {
  return `\\x${Buffer.from(`account-email:${token}`).toString("hex")}`;
}

function grant(overrides: {
  userId: string;
  clientId?: string;
  clientName: string;
}) {
  return {
    grantId: "d0000000-0000-4000-8000-000000000009",
    userId: overrides.userId,
    userName: "Someone",
    userRole: "investor" as const,
    clientId: overrides.clientId ?? "c0000000-0000-4000-8000-0000000000ff",
    clientName: overrides.clientName,
    redirectHost: "claude.ai",
    approvedAt: "2026-12-01T00:00:00Z",
    mfaVerifiedAt: null,
    revokedAt: null,
    revokeReason: null,
    lastUsedAt: null,
    callsLastHour: 0,
    writesLastHour: 0,
    refusals: 0,
    lastRefusedAt: null,
    lastRefusalCode: null,
  };
}
