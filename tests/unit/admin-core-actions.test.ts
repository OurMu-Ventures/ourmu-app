import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }));
vi.mock("@/lib/db", () => ({ audit: vi.fn(), requestId: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: "https://portal.example" }),
}));

import {
  acceptPartnerImport,
  claimLegacyPartner,
  createAgreementVersion,
  releasePartnerPortalWelcomeCampaign,
  sendPartnerPortalWelcomeTest,
  setCycleStatus,
} from "@/actions/admin";
import { requireAdmin } from "@/lib/auth";
import { audit, requestId } from "@/lib/db";
import { sendTransactionalEmail } from "@/lib/email/send";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";

import { recordingDb, type RecordedQuery } from "./helpers/mcp-session";

// The Server Actions in src/actions/admin.ts that had no test before they
// became thin wrappers over src/lib/commands/admin.ts. These pin what the
// forms rely on: the messages, the order and arguments of the database calls,
// the audit rows and the paths revalidated.

const initial = { ok: false, message: "" };
const UUID = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";

function form(fields: Record<string, string>) {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
}

type Answer = Parameters<typeof recordingDb>[0];
type AuthAdmin = {
  createUser: ReturnType<typeof vi.fn>;
  listUsers: ReturnType<typeof vi.fn>;
};

function withDb(answer?: Answer, authAdmin?: AuthAdmin) {
  const recorded = recordingDb(answer);
  vi.mocked(createAdminClient).mockReturnValue({
    ...recorded.db,
    auth: { admin: authAdmin },
  } as unknown as ReturnType<typeof createAdminClient>);
  return recorded;
}

function session(level: "aal1" | "aal2") {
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

const has = (query: RecordedQuery, method: string) =>
  query.calls.some((call) => call.method === method);

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(requireAdmin).mockResolvedValue({ id: "admin-1" } as Awaited<
    ReturnType<typeof requireAdmin>
  >);
  vi.mocked(requestId).mockReturnValue(
    "request-1" as ReturnType<typeof requestId>,
  );
  session("aal2");
});

describe("setCycleStatus (Server Action)", () => {
  const cycles =
    (
      current: { status: string; agreement_version_id: string | null } | null,
      agreement: Record<string, unknown> | null = null,
      updateError: { code: string } | null = null,
    ): Answer =>
    (query) => {
      if (!("table" in query)) return { data: null, error: null };
      if (query.table === "agreement_versions") return { data: agreement };
      return has(query, "update")
        ? { error: updateError }
        : { data: current };
    };
  const approved = {
    is_legally_approved: true,
    published_at: "2026-09-01T00:00:00Z",
    template_markdown: "Approved text",
  };

  it("throws on a malformed request before touching the database", async () => {
    await expect(
      setCycleStatus(form({ cycleId: "nope", status: "open" })),
    ).rejects.toThrow();
    await expect(
      setCycleStatus(form({ cycleId: UUID, status: "draft" })),
    ).rejects.toThrow();
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("throws when the cycle is missing or the step is not the next one", async () => {
    withDb(cycles(null));
    await expect(
      setCycleStatus(form({ cycleId: UUID, status: "open" })),
    ).rejects.toThrow("Cycle not found");
    withDb(cycles({ status: "open", agreement_version_id: "a" }));
    await expect(
      setCycleStatus(form({ cycleId: UUID, status: "matured" })),
    ).rejects.toThrow("The open cycle cannot transition to matured.");
    expect(audit).not.toHaveBeenCalled();
  });

  it("opens only with a published, approved agreement that has no placeholder", async () => {
    withDb(cycles({ status: "draft", agreement_version_id: null }));
    await expect(
      setCycleStatus(form({ cycleId: UUID, status: "open" })),
    ).rejects.toThrow(
      "An approved agreement is required before opening a cycle.",
    );
    for (const agreement of [
      null,
      { ...approved, is_legally_approved: false },
      { ...approved, published_at: null },
      { ...approved, template_markdown: "Fee: TBD" },
    ]) {
      const { queries } = withDb(
        cycles({ status: "draft", agreement_version_id: "a" }, agreement),
      );
      await expect(
        setCycleStatus(form({ cycleId: UUID, status: "open" })),
      ).rejects.toThrow(
        "A published, legally approved, non-placeholder agreement is required.",
      );
      expect(queries).toHaveLength(2);
    }
  });

  it("says when another cycle is already open, and when the change fails otherwise", async () => {
    withDb(
      cycles({ status: "draft", agreement_version_id: "a" }, approved, {
        code: "23505",
      }),
    );
    await expect(
      setCycleStatus(form({ cycleId: UUID, status: "open" })),
    ).rejects.toThrow("Another cycle is already open.");
    withDb(
      cycles({ status: "open", agreement_version_id: "a" }, approved, {
        code: "23505",
      }),
    );
    await expect(
      setCycleStatus(form({ cycleId: UUID, status: "closed" })),
    ).rejects.toThrow("Cycle status change failed.");
    expect(audit).not.toHaveBeenCalled();
  });

  it("changes the status, audits it and returns nothing", async () => {
    const { queries } = withDb(
      cycles({ status: "draft", agreement_version_id: "agreement-1" }, approved),
    );
    expect(
      await setCycleStatus(form({ cycleId: UUID, status: "open" })),
    ).toBeUndefined();
    expect(createAdminClient).toHaveBeenCalledTimes(1);
    expect(queries.map((query) => query.table)).toStrictEqual([
      "investment_cycles",
      "agreement_versions",
      "investment_cycles",
    ]);
    expect(queries[0].calls).toStrictEqual([
      { method: "select", args: ["status,agreement_version_id"] },
      { method: "eq", args: ["id", UUID] },
      { method: "single", args: [] },
    ]);
    expect(queries[1].calls).toContainEqual({
      method: "eq",
      args: ["id", "agreement-1"],
    });
    expect(queries[2].calls).toStrictEqual([
      { method: "update", args: [{ status: "open" }] },
      { method: "eq", args: ["id", UUID] },
    ]);
    expect(audit).toHaveBeenCalledWith({
      actorId: "admin-1",
      action: "cycle.open",
      entityType: "investment_cycle",
      entityId: UUID,
      requestId: "request-1",
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/cycles");
  });

  it("closes and matures without reading the agreement", async () => {
    const { queries } = withDb(
      cycles({ status: "closed", agreement_version_id: null }),
    );
    await setCycleStatus(form({ cycleId: UUID, status: "matured" }));
    expect(queries).toHaveLength(2);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ action: "cycle.matured" }),
    );
  });
});

describe("createAgreementVersion (Server Action)", () => {
  const template = `  ${"Approved clause. ".repeat(40)}  `;
  const fields = {
    version: " 2026-12 ",
    title: " Participation Agreement ",
    template,
    legalConfirmation: "yes",
  };
  const refusal = {
    ok: false,
    message:
      "A complete legally approved template (at least 500 characters, no placeholders) and confirmation are required.",
  };

  it("needs every field, a full text without placeholders, and the attestation", async () => {
    const { legalConfirmation: _unticked, ...unticked } = fields;
    void _unticked;
    for (const bad of [
      { ...fields, version: "  " },
      { ...fields, title: "" },
      { ...fields, template: "Too short." },
      { ...fields, template: `${template} Fee: tbd` },
      { ...fields, template: `${template} PLACEHOLDER` },
      { ...fields, legalConfirmation: "on" },
      unticked,
    ]) {
      expect(
        await createAgreementVersion(initial, form(bad)),
      ).toStrictEqual(refusal);
    }
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("publishes the trimmed text with its hash, approved by the administrator, without an audit row", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-01T09:00:00Z"));
    try {
      const { queries } = withDb(() => ({ error: null }));
      expect(
        await createAgreementVersion(initial, form(fields)),
      ).toStrictEqual({
        ok: true,
        message: "Immutable agreement version published.",
      });
      expect(queries).toHaveLength(1);
      expect(queries[0].table).toBe("agreement_versions");
      expect(queries[0].calls).toStrictEqual([
        {
          method: "insert",
          args: [
            {
              version: "2026-12",
              title: "Participation Agreement",
              template_markdown: template.trim(),
              content_hash: createHash("sha256")
                .update(template.trim())
                .digest("hex"),
              is_legally_approved: true,
              approved_by: "admin-1",
              approved_at: "2026-12-01T09:00:00.000Z",
              published_at: "2026-12-01T09:00:00.000Z",
            },
          ],
        },
      ]);
      expect(audit).not.toHaveBeenCalled();
      expect(requestId).not.toHaveBeenCalled();
      expect(revalidatePath).toHaveBeenCalledWith("/admin/cycles");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed publication without revalidating", async () => {
    withDb(() => ({ error: { message: "duplicate" } }));
    expect(await createAgreementVersion(initial, form(fields))).toStrictEqual({
      ok: false,
      message: "Agreement publication failed.",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("sendPartnerPortalWelcomeTest (Server Action)", () => {
  const campaign =
    (
      status: string | null,
      email: string | null = "admin@example.test",
      rpcError: unknown = null,
    ): Answer =>
    (query) => {
      if ("rpc" in query) return { error: rpcError };
      if (query.table === "email_campaigns")
        return { data: status ? { status } : null };
      return { data: email ? { email } : null };
    };

  it("sends only while the campaign is a draft", async () => {
    for (const status of ["test_sent", "released"]) {
      withDb(campaign(status));
      expect(await sendPartnerPortalWelcomeTest()).toStrictEqual({
        ok: false,
        message: "The campaign test has already been sent.",
      });
    }
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("needs the administrator's verified primary address", async () => {
    const { queries } = withDb(campaign(null, null));
    expect(await sendPartnerPortalWelcomeTest()).toStrictEqual({
      ok: false,
      message: "Your verified primary email could not be found.",
    });
    expect(queries[1].table).toBe("account_emails");
    expect(queries[1].calls).toStrictEqual([
      { method: "select", args: ["email"] },
      { method: "eq", args: ["user_id", "admin-1"] },
      { method: "eq", args: ["is_primary", true] },
      { method: "not", args: ["verified_at", "is", null] },
      { method: "maybeSingle", args: [] },
    ]);
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
  });

  it("sends the test to that address and records it with the session's two-factor level", async () => {
    vi.mocked(sendTransactionalEmail).mockResolvedValue("message-1");
    const { rpcs, queries } = withDb(campaign("draft"));
    expect(await sendPartnerPortalWelcomeTest()).toStrictEqual({
      ok: true,
      message:
        "Test email sent to your verified admin address (admin@example.test).",
    });
    expect(createAdminClient).toHaveBeenCalledTimes(1);
    expect(queries[0].calls).toContainEqual({
      method: "eq",
      args: ["campaign_key", "partner_portal_welcome_2026"],
    });
    expect(sendTransactionalEmail).toHaveBeenCalledWith({
      to: "admin@example.test",
      template: "portal_announcement",
      actionUrl: "https://portal.example",
      idempotencyKey: "ourmu-portal-announcement-test-v1",
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "mark_partner_portal_welcome_test_sent",
        args: {
          p_admin_id: "admin-1",
          p_provider_message_id: "message-1",
          p_admin_aal2: true,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/announcements");
  });

  it("does not claim two-factor for a lower session", async () => {
    session("aal1");
    vi.mocked(sendTransactionalEmail).mockResolvedValue("message-1");
    const { rpcs } = withDb(campaign(null));
    await sendPartnerPortalWelcomeTest();
    expect(rpcs[0].args).toMatchObject({ p_admin_aal2: false });
  });

  it("reports a send that failed or returned no message id, recording nothing", async () => {
    const failure = {
      ok: false,
      message:
        "Test email could not be sent. Check the Resend setup and try again.",
    };
    const { rpcs } = withDb(campaign("draft"));
    vi.mocked(sendTransactionalEmail).mockRejectedValueOnce(new Error("x"));
    expect(await sendPartnerPortalWelcomeTest()).toStrictEqual(failure);
    vi.mocked(sendTransactionalEmail).mockResolvedValueOnce(
      null as unknown as string,
    );
    expect(await sendPartnerPortalWelcomeTest()).toStrictEqual(failure);
    expect(rpcs).toStrictEqual([]);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("says when the email went out but could not be recorded", async () => {
    vi.mocked(sendTransactionalEmail).mockResolvedValue("message-1");
    withDb(campaign("draft", "admin@example.test", { message: "denied" }));
    expect(await sendPartnerPortalWelcomeTest()).toStrictEqual({
      ok: false,
      message:
        "The test email was sent, but its status could not be recorded. Refresh and retry safely.",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("releasePartnerPortalWelcomeCampaign (Server Action)", () => {
  it("refuses a count that is not a whole number from 1 to 500", async () => {
    for (const count of [0, 501, 1.5, Number.NaN, "12" as unknown as number]) {
      expect(await releasePartnerPortalWelcomeCampaign(count)).toStrictEqual({
        ok: false,
        message: "Refresh the audience preview before releasing.",
      });
    }
    expect(createClient).not.toHaveBeenCalled();
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("releases for the reviewed count and returns the campaign", async () => {
    const released = { campaign_id: "c-1", recipient_count: 42 };
    const { rpcs } = withDb(() => ({ data: released, error: null }));
    expect(await releasePartnerPortalWelcomeCampaign(42)).toStrictEqual({
      ok: true,
      message: "Campaign queued.",
      campaign: released,
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "release_partner_portal_welcome_campaign",
        args: {
          p_admin_id: "admin-1",
          p_admin_aal2: true,
          p_expected_count: 42,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/announcements");
  });

  it("explains a changed audience, a missing test and any other refusal", async () => {
    for (const [database, message] of [
      [
        "campaign recipient count changed",
        "The audience changed since preview. Refresh and review the updated count.",
      ],
      [
        "send the test before release",
        "Send the test email before releasing the campaign.",
      ],
      [
        "anything else",
        "The campaign could not be released. Refresh to check its current status.",
      ],
    ]) {
      withDb(() => ({ data: null, error: { message: database } }));
      expect(await releasePartnerPortalWelcomeCampaign(42)).toStrictEqual({
        ok: false,
        message,
      });
    }
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("acceptPartnerImport (Server Action)", () => {
  it("needs a batch and the exact phrase before anything else", async () => {
    for (const fields of [
      { batchId: "nope", confirmation: "ACCEPT IMPORT" },
      { batchId: UUID, confirmation: "accept import" },
      { batchId: UUID, confirmation: "" },
    ]) {
      expect(await acceptPartnerImport(initial, form(fields))).toStrictEqual({
        ok: false,
        message: "Type ACCEPT IMPORT exactly.",
      });
    }
    expect(createClient).not.toHaveBeenCalled();
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("accepts with the trimmed phrase and the session's two-factor level, then refreshes four pages", async () => {
    const { rpcs } = withDb(() => ({ data: { profiles: 3 }, error: null }));
    expect(
      await acceptPartnerImport(
        initial,
        form({ batchId: UUID, confirmation: "  ACCEPT IMPORT " }),
      ),
    ).toStrictEqual({
      ok: true,
      message: "Import accepted and reconciled records enabled.",
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "accept_partner_import",
        args: {
          p_admin_id: "admin-1",
          p_batch_id: UUID,
          p_confirmation: "ACCEPT IMPORT",
          p_admin_aal2: true,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(vi.mocked(revalidatePath).mock.calls).toStrictEqual([
      ["/admin/imports"],
      ["/admin/partners"],
      ["/admin/investments"],
      ["/admin/cycles"],
    ]);
  });

  it("passes a lower session level on and reports the database's refusal", async () => {
    session("aal1");
    const { rpcs } = withDb(() => ({ data: null, error: { message: "x" } }));
    expect(
      await acceptPartnerImport(
        initial,
        form({ batchId: UUID, confirmation: "ACCEPT IMPORT" }),
      ),
    ).toStrictEqual({
      ok: false,
      message: "Import acceptance failed. No access was enabled.",
    });
    expect(rpcs[0].args).toMatchObject({ p_admin_aal2: false });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("claimLegacyPartner (Server Action)", () => {
  const fields = {
    partnerId: UUID,
    email: "  Partner@Example.Test ",
    phone: " +256700000001 ",
    confirmation: " LINK PARTNER ",
  };
  const party =
    (
      row: { canonical_name: string; profile_id: string | null } | null,
      rpcError: unknown = null,
    ): Answer =>
    (query) =>
      "rpc" in query ? { error: rpcError } : { data: row };
  const authAdmin = (
    created: { id: string } | null,
    listed: { id: string; email?: string }[] = [],
  ): AuthAdmin => ({
    createUser: vi.fn(async () => ({
      data: { user: created },
      error: created ? null : { message: "exists" },
    })),
    listUsers: vi.fn(async () => ({ data: { users: listed } })),
  });

  it("needs a partner, a valid email and the exact phrase", async () => {
    for (const bad of [
      { ...fields, partnerId: "nope" },
      { ...fields, email: "not-an-email" },
      { ...fields, confirmation: "link partner" },
    ]) {
      expect(await claimLegacyPartner(initial, form(bad))).toStrictEqual({
        ok: false,
        message: "Enter a valid email and type LINK PARTNER exactly.",
      });
    }
    expect(createClient).not.toHaveBeenCalled();
  });

  it("needs a two-factor session before it reads anything", async () => {
    session("aal1");
    expect(await claimLegacyPartner(initial, form(fields))).toStrictEqual({
      ok: false,
      message: "A current AAL2 session is required.",
    });
    expect(createAdminClient).not.toHaveBeenCalled();
  });

  it("refuses a partner that is missing or already linked", async () => {
    const auth = authAdmin({ id: "user-1" });
    for (const row of [null, { canonical_name: "A", profile_id: "p-1" }]) {
      withDb(party(row), auth);
      expect(await claimLegacyPartner(initial, form(fields))).toStrictEqual({
        ok: false,
        message: "This legacy partner is unavailable or already linked.",
      });
    }
    expect(auth.createUser).not.toHaveBeenCalled();
  });

  it("creates an unconfirmed login under the legacy name and links the history", async () => {
    const auth = authAdmin({ id: "user-1" });
    const { queries, rpcs } = withDb(
      party({ canonical_name: "Legacy Partner", profile_id: null }),
      auth,
    );
    expect(await claimLegacyPartner(initial, form(fields))).toStrictEqual({
      ok: true,
      message: "Legacy history linked. No email was sent automatically.",
    });
    expect(queries[0].table).toBe("legacy_partner_identities");
    expect(queries[0].calls).toStrictEqual([
      { method: "select", args: ["canonical_name,profile_id"] },
      { method: "eq", args: ["id", UUID] },
      { method: "single", args: [] },
    ]);
    expect(auth.createUser).toHaveBeenCalledWith({
      email: "partner@example.test",
      email_confirm: false,
      user_metadata: { legal_name: "Legacy Partner" },
    });
    expect(auth.listUsers).not.toHaveBeenCalled();
    expect(rpcs).toStrictEqual([
      {
        rpc: "link_legacy_partner",
        args: {
          p_admin_id: "admin-1",
          p_legacy_partner_id: UUID,
          p_auth_user_id: "user-1",
          p_email: "partner@example.test",
          p_phone: "+256700000001",
          p_confirmation: "LINK PARTNER",
          p_admin_aal2: true,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/partners");
  });

  it("reuses an existing login with that email, and sends an empty phone when none is given", async () => {
    const auth = authAdmin(null, [
      { id: "user-0", email: "other@example.test" },
      { id: "user-7", email: "Partner@Example.Test" },
    ]);
    const { rpcs } = withDb(
      party({ canonical_name: "Legacy Partner", profile_id: null }),
      auth,
    );
    const { phone: _phone, ...withoutPhone } = fields;
    void _phone;
    expect(
      (await claimLegacyPartner(initial, form(withoutPhone))).ok,
    ).toBe(true);
    expect(auth.listUsers).toHaveBeenCalledWith({ page: 1, perPage: 1000 });
    expect(rpcs[0].args).toMatchObject({
      p_auth_user_id: "user-7",
      p_phone: "",
    });
  });

  it("stops when no login can be created or found, and when the link fails", async () => {
    const { rpcs } = withDb(
      party({ canonical_name: "Legacy Partner", profile_id: null }),
      authAdmin(null, []),
    );
    expect(await claimLegacyPartner(initial, form(fields))).toStrictEqual({
      ok: false,
      message: "The login account could not be created or safely reused.",
    });
    expect(rpcs).toStrictEqual([]);
    withDb(
      party({ canonical_name: "Legacy Partner", profile_id: null }, {
        message: "duplicate profile",
      }),
      authAdmin({ id: "user-1" }),
    );
    expect(await claimLegacyPartner(initial, form(fields))).toStrictEqual({
      ok: false,
      message: "The account exists but the legacy history was not linked.",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
