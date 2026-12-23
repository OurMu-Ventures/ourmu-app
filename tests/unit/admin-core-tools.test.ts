import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db", () => ({ audit: vi.fn(), requestId: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: vi.fn() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: vi.fn() }));
vi.mock("@/lib/email/send", () => ({ sendTransactionalEmail: vi.fn() }));
vi.mock("@/lib/jobs", () => ({ processDueJobs: vi.fn() }));
vi.mock("@/lib/email-campaign", () => ({
  PARTNER_PORTAL_CAMPAIGN_KEY: "partner_portal_welcome_2026",
  getPartnerPortalWelcomeAudience: vi.fn(),
}));
vi.mock("@/lib/mcp/store", () => ({ callsForRequests: vi.fn() }));
vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: "https://portal.example" }),
}));

import {
  agreementVersionInput,
  campaignReleaseInput,
  claimLegacyPartner,
  createCycle,
  cycleFieldsInput,
  cycleInput,
  cycleStatusInput,
  cycleUpdateFieldsInput,
  jobInput,
  jobReconciliationInput,
  maturityEmailSettingsInput,
  reconcileJobDelivery,
  retryJob,
  saveMaturityEmailSettings,
} from "@/lib/commands/admin";
import type { CommandResult } from "@/lib/commands/result";
import { audit, requestId } from "@/lib/db";
import { getPartnerPortalWelcomeAudience } from "@/lib/email-campaign";
import { sendTransactionalEmail } from "@/lib/email/send";
import { processDueJobs } from "@/lib/jobs";
import { encodeCursor } from "@/lib/mcp/pagination";
import { callsForRequests } from "@/lib/mcp/store";
import { adminCoreTools } from "@/lib/mcp/tools/admin-core";
import { adminCoreToolMeta } from "@/lib/mcp/tools/admin-core.meta";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { revalidatePath } from "next/cache";

import {
  ADMIN_ID,
  CLIENT_ID,
  recordingDb,
  testContext,
  type RecordedQuery,
} from "./helpers/mcp-session";

// The admin-core tools and the commands behind them, on the agent channel.
// The Server Actions over the same commands are pinned in
// admin-core-actions.test.ts and the older per-action tests.

const UUID = "6d1c4f63-6c7a-4b8e-9f1e-0d4f2c3b1a01";
const call = {
  requestId: "call-request",
  tool: "t",
  confirmed: false,
  linkRequestId: vi.fn(),
};

type Answer = Parameters<typeof recordingDb>[0];
type Data = Record<string, unknown>;

function toolNamed(name: string) {
  const tool = adminCoreTools.find((item) => item.meta.name === name);
  if (!tool) throw new Error(`No admin-core tool named ${name}.`);
  return tool;
}

/** Runs a tool's handler as the wrapper would: arguments parsed by its schema. */
async function run(
  name: string,
  args: Record<string, unknown>,
  db: unknown,
  options: { role?: "investor" | "admin"; mfa?: boolean } = {},
) {
  const tool = toolNamed(name);
  const parsed = tool.meta.inputSchema.parse(args);
  const ctx = testContext(tool.meta.role, { db, ...options });
  return tool.handler(ctx, parsed, call);
}

const dataOf = (result: CommandResult<unknown>) => {
  if (!result.ok) throw new Error(`Expected success, got ${result.code}.`);
  return result.data as Data;
};
const has = (query: RecordedQuery, method: string) =>
  query.calls.some((item) => item.method === method);
const selected = (query: RecordedQuery) =>
  String(query.calls.find((item) => item.method === "select")?.args[0] ?? "");

function expectNothingWebOnly() {
  expect(createAdminClient).not.toHaveBeenCalled();
  expect(createClient).not.toHaveBeenCalled();
  expect(requestId).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(callsForRequests).mockResolvedValue([]);
});

describe("admin-core tool definitions", () => {
  it("gives every declared tool exactly one handler", () => {
    expect(adminCoreTools.map((tool) => tool.meta)).toStrictEqual(
      adminCoreToolMeta,
    );
    expect(new Set(adminCoreToolMeta.map((meta) => meta.name)).size).toBe(
      adminCoreToolMeta.length,
    );
  });

  it("uses the commands' own input schemas", () => {
    for (const [name, schema] of [
      ["admin_cycle_create", cycleFieldsInput],
      ["admin_cycle_update", cycleUpdateFieldsInput],
      ["admin_cycle_set_status", cycleStatusInput],
      ["admin_agreement_version_publish", agreementVersionInput],
      ["admin_maturity_email_settings_set", maturityEmailSettingsInput],
      ["admin_job_retry", jobInput],
      ["admin_job_resolve_cc_review", jobInput],
      ["admin_job_reconcile_delivery", jobReconciliationInput],
      ["admin_announcement_release", campaignReleaseInput],
    ] as const) {
      expect(toolNamed(name).meta.inputSchema, name).toBe(schema);
    }
  });

  it("keeps the typed phrases and the legal attestation as required arguments", () => {
    const accept = toolNamed("admin_import_accept").meta.inputSchema;
    expect(accept.safeParse({ batchId: UUID }).success).toBe(false);
    expect(
      accept.safeParse({ batchId: UUID, typedConfirmation: "accept import" })
        .success,
    ).toBe(false);
    expect(
      accept.safeParse({ batchId: UUID, typedConfirmation: "ACCEPT IMPORT" })
        .success,
    ).toBe(true);
    expect(Object.keys(accept.shape)).not.toContain("confirmation");

    const link = toolNamed("admin_legacy_partner_link").meta.inputSchema;
    expect(
      link.safeParse({ partnerId: UUID, email: "a@b.test" }).success,
    ).toBe(false);
    expect(
      link.parse({
        partnerId: UUID,
        email: " A@B.test ",
        typedConfirmation: "LINK PARTNER",
      }),
    ).toMatchObject({ email: "a@b.test" });

    const publish = toolNamed("admin_agreement_version_publish").meta
      .inputSchema;
    const text = "Approved clause. ".repeat(40);
    expect(
      publish.safeParse({ version: "1", title: "T", template: text }).success,
    ).toBe(false);
    expect(
      publish.safeParse({
        version: "1",
        title: "T",
        template: text,
        legalConfirmation: "yes",
      }).success,
    ).toBe(true);
  });

  it("asks for an emailed code only for the import, and counts the one direct email", () => {
    const critical = adminCoreToolMeta
      .filter((meta) => meta.critical)
      .map((meta) => meta.name);
    expect(critical).toStrictEqual([
      "admin_bank_instructions_set",
      "admin_import_accept",
    ]);
    const emails = adminCoreToolMeta
      .filter((meta) => meta.emailCount > 0)
      .map((meta) => [meta.name, meta.emailCount]);
    expect(emails).toStrictEqual([["admin_announcement_send_test", 1]]);
  });

  it("pages every list and refuses a cursor it did not issue", async () => {
    const lists = adminCoreToolMeta.filter((meta) =>
      /_list$|_reading_report$/.test(meta.name),
    );
    expect(lists.map((meta) => meta.name)).toStrictEqual([
      "admin_closure_requests_list",
      "admin_newsletter_reading_report",
      "admin_cycles_list",
      "admin_jobs_list",
      "admin_imports_list",
      "admin_audit_events_list",
    ]);
    for (const meta of lists) {
      expect(Object.keys(meta.inputSchema.shape), meta.name).toEqual(
        expect.arrayContaining(["limit", "cursor"]),
      );
      const { db } = recordingDb(() => ({ data: [], error: null }));
      const result = await run(meta.name, { cursor: "not-a-cursor" }, db);
      expect(result, meta.name).toMatchObject({
        ok: false,
        code: "invalid_cursor",
      });
    }
  });
});

describe("cycle tools", () => {
  const fields = {
    name: "March 2027",
    opensAt: "2026-10-01",
    closesAt: "2026-10-15",
    maturityDate: "2027-03-31",
    projectedReturnBps: "3000",
    capacityUgx: "50000000",
  };

  it("applies the form's date rules before any database call", async () => {
    const { db, queries } = recordingDb();
    expect(
      await run("admin_cycle_create", { ...fields, maturityDate: "2027-03-15" }, db),
    ).toMatchObject({
      ok: false,
      code: "invalid_input",
      message: "Maturity date must be the last day of its month.",
    });
    expect(
      await run("admin_cycle_create", { ...fields, closesAt: "2026-09-01" }, db),
    ).toMatchObject({
      message: "Closing date must be on or after the opening date.",
    });
    expect(queries).toStrictEqual([]);
  });

  it("creates the draft bound to the newest approved agreement and marks the audit row as an agent's", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && query.table === "agreement_versions"
        ? { data: { id: "agreement-9", template_markdown: "Approved" } }
        : { data: { id: "cycle-9" }, error: null },
    );
    const result = await run("admin_cycle_create", fields, db);
    expect(result).toStrictEqual({
      ok: true,
      message: "Draft cycle created.",
      data: { cycleId: "cycle-9" },
    });
    expect(queries[1].calls[0]).toStrictEqual({
      method: "insert",
      args: [
        {
          name: "March 2027",
          opens_at: "2026-09-30T21:00:00.000Z",
          closes_at: "2026-10-15T20:59:59.999Z",
          maturity_date: "2027-03-31",
          capacity_ugx: 50_000_000,
          projected_return_bps: 3000,
          agreement_version_id: "agreement-9",
          created_by: ADMIN_ID,
        },
      ],
    });
    expect(audit).toHaveBeenCalledWith({
      actorId: ADMIN_ID,
      action: "cycle.created",
      entityType: "investment_cycle",
      entityId: "cycle-9",
      requestId: "request-1",
      metadata: { channel: "mcp", client_id: CLIENT_ID },
    });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/cycles");
    expectNothingWebOnly();
  });

  it("asks for a rate-field agreement for a 25% cycle and says so when there is none", async () => {
    const { db, queries } = recordingDb();
    const ctx = testContext("admin", { db });
    const input = cycleInput.parse({ ...fields, projectedReturnBps: "2500" });
    expect(await createCycle(ctx, input)).toMatchObject({
      ok: false,
      code: "approved_agreement_required",
      message:
        "Publish an approved agreement with the projected return rate field before creating a 25% cycle.",
    });
    expect(queries[0].calls).toContainEqual({
      method: "like",
      args: ["template_markdown", "%{{PROJECTED\\_RETURN\\_RATE}}%"],
    });
    expect(queries).toHaveLength(1);
    expect(audit).not.toHaveBeenCalled();
  });

  const cycleRow = (overrides: Data = {}) => ({
    id: UUID,
    name: "March 2027",
    status: "draft",
    record_origin: "portal",
    opens_at: "2026-10-01T00:00:00+03:00",
    closes_at: "2026-10-15T23:59:59.999+03:00",
    maturity_date: "2027-03-31",
    capacity_ugx: 50_000_000,
    capacity_units: 400,
    projected_return_bps: 3000,
    actual_return_bps: null,
    actual_return_late_entry: false,
    actual_return_recorded_at: null,
    actual_return_recorded_by: null,
    ...overrides,
  });

  it("edits only a draft the page would offer to edit", async () => {
    for (const row of [
      null,
      cycleRow({ status: "open" }),
      cycleRow({ record_origin: "legacy_import" }),
    ]) {
      const { db, queries } = recordingDb((query) =>
        "rpc" in query ? { data: null } : { data: row ? [row] : [], error: null },
      );
      expect(
        await run("admin_cycle_update", { ...fields, cycleId: UUID }, db),
      ).toMatchObject({
        ok: false,
        code: "cycle_not_draft",
        message: "Only a valid draft cycle can be edited.",
      });
      expect(queries.some((query) => has(query, "update"))).toBe(false);
    }
    const { db, queries } = recordingDb((query) => {
      if (!("table" in query)) return { data: null };
      if (query.table === "agreement_versions")
        return { data: { id: "agreement-9", template_markdown: "Approved" } };
      return has(query, "update")
        ? { data: { id: UUID }, error: null }
        : { data: [cycleRow()], error: null };
    });
    expect(
      await run("admin_cycle_update", { ...fields, cycleId: UUID }, db),
    ).toStrictEqual({
      ok: true,
      message: "Draft cycle updated.",
      data: { cycleId: UUID },
    });
    const update = queries.find((query) => has(query, "update"))!;
    expect(update.calls).toContainEqual({ method: "eq", args: ["status", "draft"] });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "cycle.updated",
        metadata: { channel: "mcp", client_id: CLIENT_ID },
      }),
    );
  });

  it("returns business refusals of a status change as codes, not throws", async () => {
    const { db } = recordingDb(() => ({
      data: { status: "open", agreement_version_id: "a" },
    }));
    expect(
      await run("admin_cycle_set_status", { cycleId: UUID, status: "matured" }, db),
    ).toStrictEqual({
      ok: false,
      code: "cycle_transition_not_allowed",
      message: "The open cycle cannot transition to matured.",
    });
  });

  it("lists cycles as the page shows them, a page at a time, with the caller's two-factor state", async () => {
    const funded = cycleRow({
      id: "22222222-2222-4222-8222-222222222222",
      status: "matured",
      actual_return_bps: 2800,
      actual_return_recorded_at: "2027-04-01T08:00:00Z",
      actual_return_recorded_by: "recorder-1",
    });
    const state = {
      actual_return_bps: 2800,
      late_entry: false,
      locked: true,
      can_record: false,
      blocked_reason: null,
      required: false,
      investment_count: 3,
      principal_ugx: 9_000_000,
      projected_profit_ugx: 2_700_000,
      actual_profit_ugx: 2_520_000,
      total_value_ugx: 11_520_000,
      difference_from_projection_ugx: -180_000,
    };
    const { db, queries, rpcs } = recordingDb((query) => {
      if ("rpc" in query) return { data: state };
      if (query.table === "profiles")
        return { data: [{ id: "recorder-1", legal_name: "Ada Admin" }] };
      return { data: [cycleRow(), funded], error: null };
    });
    const result = await run("admin_cycles_list", { limit: 1, status: "matured" }, db);
    const data = dataOf(result) as { items: Data[]; next_cursor: string };
    expect(queries[0].calls).toStrictEqual([
      { method: "select", args: [expect.not.stringContaining("*")] },
      { method: "eq", args: ["status", "matured"] },
      { method: "order", args: ["opens_at", { ascending: false }] },
      { method: "order", args: ["id", { ascending: true }] },
      { method: "range", args: [0, 1] },
    ]);
    expect(rpcs).toStrictEqual([
      {
        rpc: "preview_cycle_actual_return",
        args: {
          p_admin_id: ADMIN_ID,
          p_admin_aal2: true,
          p_cycle_id: funded.id,
        },
      },
    ]);
    expect(data.items).toHaveLength(1);
    expect(data.items[0]).toMatchObject({
      id: UUID,
      status: "draft",
      next_status: "open",
      editable: true,
      actual_return: null,
    });
    expect(data.next_cursor).toBe(encodeCursor({ offset: 1 }));

    const one = dataOf(
      await run("admin_cycle_get", { cycleId: funded.id }, db),
    ) as { cycle: Data };
    // The fake returns both rows; the tool shows the first, as the page orders them.
    expect(one.cycle).toMatchObject({ id: UUID });
    const second = dataOf(
      await run("admin_cycles_list", { cursor: data.next_cursor }, db),
    ) as { items: Data[] };
    expect(second.items[1]).toMatchObject({
      status: "matured",
      next_status: null,
      editable: false,
      actual_return: {
        required: false,
        can_record: false,
        recording_status: "Locked at maturity",
        recorded_by: "Ada Admin",
        investment_count: 3,
        actual_profit_ugx: 2_520_000,
        total_value_ugx: 11_520_000,
      },
    });
    expect(JSON.stringify(second)).not.toContain("difference_from_projection");
  });

  it("says when cycles cannot be read or the cycle does not exist", async () => {
    expect(
      await run(
        "admin_cycles_list",
        {},
        recordingDb(() => ({ data: null, error: { message: "x" } })).db,
      ),
    ).toMatchObject({ ok: false, code: "cycles_unavailable", retryable: true });
    expect(
      await run(
        "admin_cycle_get",
        { cycleId: UUID },
        recordingDb(() => ({ data: [], error: null })).db,
      ),
    ).toMatchObject({ ok: false, code: "cycle_not_found" });
  });

  it("returns the agreement text the publish form offers", async () => {
    const data = dataOf(await run("admin_agreement_template_get", {}, {}));
    expect(data.title).toBe("OURMU Project Participation Agreement");
    expect(String(data.template).length).toBeGreaterThan(500);
    expect(
      agreementVersionInput.safeParse({ ...data, legalConfirmation: "yes" })
        .success,
    ).toBe(true);
  });
});

describe("settings tools", () => {
  it("replaces the maturity contacts with the grant's two-factor state and the call's request id", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    expect(
      await run(
        "admin_maturity_email_settings_set",
        { contacts: [" Team@Example.test", "team@example.test", "b@example.test"], enabled: true },
        db,
      ),
    ).toStrictEqual({
      ok: true,
      message: "Maturity email contacts updated.",
      data: { contacts: ["team@example.test", "b@example.test"], enabled: true },
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "update_maturity_email_settings",
        args: {
          p_admin_id: ADMIN_ID,
          p_admin_aal2: true,
          p_contacts: ["team@example.test", "b@example.test"],
          p_enabled: true,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/settings");
    expectNothingWebOnly();
  });

  it("applies the form's contact rules to the arguments", () => {
    const schema = toolNamed("admin_maturity_email_settings_set").meta.inputSchema;
    const eleven = Array.from({ length: 11 }, (_, index) => `t${index}@example.test`);
    expect(schema.safeParse({ contacts: [], enabled: true }).success).toBe(false);
    expect(schema.safeParse({ contacts: [], enabled: false }).success).toBe(true);
    expect(schema.safeParse({ contacts: ["nope"], enabled: false }).success).toBe(false);
    expect(schema.safeParse({ contacts: eleven, enabled: true }).success).toBe(false);
    expect(
      schema.safeParse({ contacts: [...eleven.slice(0, 10), "T0@example.test"], enabled: true })
        .success,
    ).toBe(true);
  });

  it("passes a stale grant's two-factor state on rather than claiming it", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: { message: "denied" } }));
    const ctx = testContext("admin", { db, mfa: false });
    expect(
      await saveMaturityEmailSettings(ctx, { contacts: [], enabled: false }),
    ).toMatchObject({ ok: false, code: "maturity_email_settings_not_updated" });
    expect(rpcs[0].args).toMatchObject({ p_admin_aal2: false });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("job tools", () => {
  const job = (overrides: Data = {}) => ({
    id: UUID,
    created_at: "2026-12-01T08:00:00Z",
    kind: "send_email",
    entity_type: "maturity_instruction",
    entity_id: "entity-1",
    status: "succeeded",
    attempts: 1,
    max_attempts: 5,
    last_error_code: null,
    available_at: "2026-12-01T09:00:00Z",
    cc_review_required: false,
    provider_message_id: "msg-1",
    ...overrides,
  });

  it("lists what the page lists, never the payload, with the actions the page offers", async () => {
    const flagged = job({ id: "flagged", cc_review_required: true });
    const recent = [
      job({ id: "dead", status: "dead", last_error_code: "SMTP" }),
      job({ id: "unknown", status: "dead", last_error_code: "NEEDS_RECONCILIATION" }),
      job({ id: "held", status: "pending", last_error_code: "EMAIL_BUDGET_DEFERRED" }),
      flagged,
      job({ id: "fine" }),
    ];
    const { db, queries } = recordingDb((query) =>
      "table" in query && has(query, "eq")
        ? { data: [flagged], error: null }
        : { data: recent, error: null },
    );
    const data = dataOf(await run("admin_jobs_list", {}, db)) as { items: Data[] };
    for (const query of queries) {
      expect(selected(query)).not.toContain("payload");
      expect(selected(query)).not.toContain("*");
    }
    expect(queries[0].calls).toContainEqual({ method: "limit", args: [250] });
    expect(data.items.map((item) => [item.id, item.actions])).toStrictEqual([
      ["flagged", ["admin_job_resolve_cc_review"]],
      ["dead", ["admin_job_retry"]],
      ["unknown", ["admin_job_reconcile_delivery"]],
      ["held", ["admin_job_retry"]],
      ["fine", []],
    ]);
    expect(data.items[3]).toMatchObject({ next_check_at: "2026-12-01T09:00:00Z" });
    expect(data.items[4]).toMatchObject({ next_check_at: null });

    const acting = dataOf(
      await run("admin_jobs_list", { needsAction: true, status: "dead", limit: 1 }, db),
    ) as { items: Data[]; next_cursor: string };
    expect(acting.items.map((item) => item.id)).toStrictEqual(["dead"]);
    const next = dataOf(
      await run(
        "admin_jobs_list",
        { needsAction: true, status: "dead", limit: 1, cursor: acting.next_cursor },
        db,
      ),
    ) as { items: Data[]; next_cursor: null };
    expect(next.items.map((item) => item.id)).toStrictEqual(["unknown"]);
    expect(next.next_cursor).toBeNull();
  });

  it("will not retry an email whose delivery is unknown", async () => {
    const { db, queries } = recordingDb(() => ({
      data: {
        id: UUID,
        status: "dead",
        last_error_code: "NEEDS_RECONCILIATION",
        cc_review_required: false,
      },
    }));
    expect(await run("admin_job_retry", { jobId: UUID }, db)).toMatchObject({
      ok: false,
      code: "job_needs_reconciliation",
    });
    expect(queries.some((query) => has(query, "update"))).toBe(false);
    expect(audit).not.toHaveBeenCalled();
  });

  it("retries a failed receipt job, resets the receipt and audits it as an agent's", async () => {
    const { db, queries } = recordingDb((query) => {
      if (!("table" in query)) return { data: null };
      if (query.table === "investment_receipts") return { error: null };
      return {
        data: {
          id: UUID,
          kind: "generate_receipt_pdf",
          entity_id: "receipt-1",
          status: "pending",
        },
        error: null,
      };
    });
    const ctx = testContext("admin", { db });
    expect(await retryJob(ctx, { jobId: UUID })).toStrictEqual({
      ok: true,
      message: "Job queued for another attempt.",
      data: { jobId: UUID },
    });
    expect(queries[1].table).toBe("investment_receipts");
    expect(queries[1].calls).toStrictEqual([
      { method: "update", args: [{ pdf_status: "generating", last_error_code: null }] },
      { method: "eq", args: ["id", "receipt-1"] },
      { method: "eq", args: ["pdf_status", "failed"] },
    ]);
    expect(audit).toHaveBeenCalledWith({
      actorId: ADMIN_ID,
      action: "job.retried",
      entityType: "job",
      entityId: UUID,
      requestId: "request-1",
      metadata: { channel: "mcp", client_id: CLIENT_ID },
    });
    expect(
      await retryJob(testContext("admin", { db: recordingDb().db }), { jobId: UUID }),
    ).toMatchObject({
      ok: false,
      code: "job_not_retryable",
      message: "Job is no longer eligible for retry",
    });
  });

  it("records a confirmed delivery with the notes and the agent marker together", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && has(query, "update")
        ? { error: null }
        : { data: { id: UUID, status: "dead", last_error_code: "NEEDS_RECONCILIATION" } },
    );
    const ctx = testContext("admin", { db });
    expect(
      await reconcileJobDelivery(ctx, {
        jobId: UUID,
        outcome: "confirmed_delivered",
        notes: "Seen in Resend",
      }),
    ).toMatchObject({ ok: true, data: { jobId: UUID, outcome: "confirmed_delivered" } });
    expect(queries[1].calls[0].args[0]).toMatchObject({
      status: "succeeded",
      last_error_code: null,
    });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "job.delivery_reconciled",
        metadata: {
          outcome: "confirmed_delivered",
          notes: "Seen in Resend",
          channel: "mcp",
          client_id: CLIENT_ID,
        },
      }),
    );
    expect(
      await reconcileJobDelivery(
        testContext("admin", { db: recordingDb().db }),
        { jobId: UUID, outcome: "authorize_resend" },
      ),
    ).toMatchObject({ ok: false, code: "job_not_awaiting_reconciliation" });
  });

  it("clears a team-copy review through the database function", async () => {
    const { db, rpcs } = recordingDb(() => ({ error: null }));
    expect(
      await run("admin_job_resolve_cc_review", { jobId: UUID }, db),
    ).toStrictEqual({
      ok: true,
      message: "CC review marked complete.",
      data: { jobId: UUID },
    });
    expect(rpcs[0]).toStrictEqual({
      rpc: "resolve_maturity_cc_review",
      args: {
        p_admin_id: ADMIN_ID,
        p_job_id: UUID,
        p_admin_aal2: true,
        p_request_id: "request-1",
      },
    });
  });

  it("returns the health the page shows and the recent runs, or null where one cannot be read", async () => {
    const health = {
      status: "warn",
      problems: [],
      warnings: [{ code: "TICK_STALE", detail: "late", extra: "hidden" }],
      dispatcher: {
        configured: true,
        cronInstalled: true,
        scheduled: true,
        cronLastRunStatus: "succeeded",
        cronLastRunAgeSec: 40,
        lastTickAt: "2026-11-03T04:16:20+00:00",
        lastTickAgeSec: 40,
        lastReason: "idle",
        lastDispatchAt: "2026-11-03T04:02:00+00:00",
        lastDispatchAgeSec: 900,
        lastOutcome: "ok",
        lastHttpStatus: 200,
        lastSuccessAt: "2026-11-03T04:02:20+00:00",
        consecutiveFailures: 0,
        noProgressStreak: 0,
        noProgressUntil: null,
        lastError: "secret upstream text",
      },
      pgNet: {
        workerRunning: true,
        queueDepth: 0,
        outstandingRequestId: 7,
        outstandingAgeSec: 3,
      },
      queue: {
        emailHold: {
          code: "EMAIL_BUDGET_DEFERRED",
          until: "2026-11-03T07:00:00+00:00",
          heldCount: 4,
        },
        oldestProcessableDueAgeSec: null,
      },
      jobs: { dead24h: 2, dropped24h: 1, openReconciliation: 1 },
      maintenance: { lastCompletedAt: "2026-11-03T00:01:00+00:00", ageSec: 100 },
    };
    const run1 = {
      id: 1,
      route: "/api/cron/jobs",
      trigger: "pg_cron",
      started_at: "2026-11-03T04:02:00Z",
      finished_at: "2026-11-03T04:02:02Z",
      ok: true,
      error_code: null,
      stop_reason: "drained",
      maintenance_status: null,
      claimed: 2,
      succeeded: 2,
      failed: 0,
      deferred: 0,
      unclaimable: 0,
      provider_accepted: 2,
    };
    const { db, rpcs } = recordingDb((query) =>
      "rpc" in query && query.rpc === "job_dispatch_health"
        ? { data: health, error: null }
        : { data: [run1], error: null },
    );
    const data = dataOf(await run("admin_job_health_get", {}, db));
    expect(rpcs).toStrictEqual([
      { rpc: "job_dispatch_health", args: { p_since_last_watchdog: false } },
      { rpc: "job_worker_recent_runs", args: { p_limit: 20 } },
    ]);
    expect(data.health).toMatchObject({
      status: "warn",
      warnings: [{ code: "TICK_STALE", detail: "late" }],
      dispatcher: { awaiting_response: true, last_outcome: null, last_http_status: null },
      email_hold: { code: "EMAIL_BUDGET_DEFERRED", held_count: 4 },
      dead_24h: 2,
      open_reconciliation: 1,
    });
    expect(JSON.stringify(data)).not.toContain("secret upstream text");
    expect(JSON.stringify(data)).not.toContain("hidden");
    expect(data.recent_runs).toStrictEqual([
      {
        started_at: run1.started_at,
        finished_at: run1.finished_at,
        route: "/api/cron/jobs",
        trigger: "pg_cron",
        claimed: 2,
        succeeded: 2,
        failed: 0,
        deferred: 0,
        unclaimable: 0,
        stop_reason: "drained",
        ok: true,
        error_code: null,
        maintenance_status: null,
      },
    ]);
    const down = dataOf(
      await run(
        "admin_job_health_get",
        {},
        recordingDb(() => ({ data: null, error: { message: "x" } })).db,
      ),
    );
    expect(down).toStrictEqual({ health: null, recent_runs: null });
  });
});

describe("announcement tools", () => {
  const status =
    (campaign: Data | null, jobs: { status: string }[] = []): Answer =>
    (query) =>
      "table" in query && query.table === "email_campaigns"
        ? { data: campaign }
        : { data: jobs, error: null };

  beforeEach(() => {
    vi.mocked(getPartnerPortalWelcomeAudience).mockResolvedValue({
      total: 42,
      partners: 40,
      admins: 2,
    });
  });

  it("reports the campaign as the page does and names the next step", async () => {
    const draft = dataOf(
      await run("admin_announcement_status_get", {}, recordingDb(status(null)).db),
    );
    expect(draft).toStrictEqual({
      audience: { total: 42, partners: 40, admins: 2 },
      status: "draft",
      test_sent_at: null,
      released_at: null,
      deliveries: null,
      complete: false,
      next_step: "admin_announcement_send_test",
    });
    const tested = dataOf(
      await run(
        "admin_announcement_status_get",
        {},
        recordingDb(
          status({ id: "c-1", status: "test_sent", test_sent_at: "2026-12-01T08:00:00Z" }),
        ).db,
      ),
    );
    expect(tested.next_step).toBe("admin_announcement_release");
    const released = {
      id: "c-1",
      status: "released",
      test_sent_at: "2026-12-01T08:00:00Z",
      released_at: "2026-12-01T09:00:00Z",
      recipient_count: 3,
    };
    const { db, queries } = recordingDb(
      status(released, [{ status: "succeeded" }, { status: "pending" }, { status: "dead" }]),
    );
    const sending = dataOf(await run("admin_announcement_status_get", {}, db));
    expect(selected(queries[0])).toBe(
      "id,status,test_sent_at,released_at,recipient_count",
    );
    expect(sending).toMatchObject({
      status: "released",
      deliveries: { recipients: 3, accepted: 1, pending: 1, failed: 1 },
      complete: false,
      next_step: "admin_announcement_process_batch",
    });
    const done = dataOf(
      await run(
        "admin_announcement_status_get",
        {},
        recordingDb(
          status(released, [
            { status: "succeeded" },
            { status: "succeeded" },
            { status: "succeeded" },
          ]),
        ).db,
      ),
    );
    expect(done).toMatchObject({ complete: true, next_step: null });
  });

  it("answers a retryable failure when the audience cannot be read", async () => {
    vi.mocked(getPartnerPortalWelcomeAudience).mockRejectedValue(
      new Error("CAMPAIGN_AUDIENCE_LOOKUP_FAILED"),
    );
    expect(
      await run("admin_announcement_status_get", {}, recordingDb(status(null)).db),
    ).toMatchObject({ ok: false, code: "campaign_status_unavailable", retryable: true });
  });

  it("sends the test to the caller's own address through the command", async () => {
    vi.mocked(sendTransactionalEmail).mockResolvedValue("message-1");
    const { db, rpcs, queries } = recordingDb((query) => {
      if ("rpc" in query) return { error: null };
      return query.table === "email_campaigns"
        ? { data: null }
        : { data: { email: "admin@example.com" } };
    });
    expect(await run("admin_announcement_send_test", {}, db)).toStrictEqual({
      ok: true,
      message: "Test email sent to your verified admin address (admin@example.com).",
      data: { sentTo: "admin@example.com" },
    });
    expect(queries[1].calls).toContainEqual({ method: "eq", args: ["user_id", ADMIN_ID] });
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
    expect(rpcs[0].args).toMatchObject({
      p_admin_id: ADMIN_ID,
      p_admin_aal2: true,
      p_request_id: "request-1",
    });
    expectNothingWebOnly();
  });

  it("releases for the reviewed count and returns what was queued", async () => {
    const queued = { campaign_id: "c-1", recipient_count: 42 };
    const { db, rpcs } = recordingDb(() => ({ data: queued, error: null }));
    expect(
      await run("admin_announcement_release", { expectedCount: 42 }, db),
    ).toStrictEqual({ ok: true, message: "Campaign queued.", data: { campaign: queued } });
    expect(rpcs[0].args).toMatchObject({ p_expected_count: 42, p_admin_aal2: true });
    expect(
      await run(
        "admin_announcement_release",
        { expectedCount: 41 },
        recordingDb(() => ({
          data: null,
          error: { message: "campaign recipient count changed" },
        })).db,
      ),
    ).toMatchObject({ ok: false, code: "campaign_audience_changed" });
  });

  it("sends one batch and returns only the figures the page reads", async () => {
    vi.mocked(processDueJobs).mockResolvedValue({
      processed: 10,
      succeeded: 9,
      failed: 1,
      dueBefore: 30,
      providerAccepted: 9,
    } as Awaited<ReturnType<typeof processDueJobs>>);
    const { db } = recordingDb(
      status({ id: "c-1", status: "released" }, [
        { status: "succeeded" },
        { status: "pending" },
      ]),
    );
    expect(await run("admin_announcement_process_batch", {}, db)).toStrictEqual({
      ok: true,
      message: "1 sent, 1 still pending.",
      data: {
        batch: { processed: 10, succeeded: 9, failed: 1 },
        sent: 1,
        pending: 1,
        running: 0,
        failed: 0,
        dead: 0,
      },
    });
    expect(processDueJobs).toHaveBeenCalledWith(10, "c-1");
    expect(
      await run(
        "admin_announcement_process_batch",
        {},
        recordingDb(status({ id: "c-1", status: "test_sent" })).db,
      ),
    ).toMatchObject({ ok: false, code: "campaign_not_released" });
  });
});

describe("overview, closure and reading tools", () => {
  it("returns the overview's figures", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-03T12:00:00Z"));
    try {
      const { db, rpcs } = recordingDb((query) => {
        if ("rpc" in query) return { data: { required: query.args !== null } };
        const select = selected(query);
        if (select === "id,name") return { data: [{ id: "cycle-due", name: "June 2026" }] };
        if (select === "requested_at") return { data: { requested_at: "2026-09-30T12:00:00Z" } };
        if (select === "id,name,capacity_units,capacity_ugx")
          return { data: { id: "cycle-open", name: "March 2027", capacity_units: 400, capacity_ugx: 5 } };
        if (select === "cycle_id,units,principal_ugx")
          return {
            data: [
              { cycle_id: "cycle-open", units: "2.5", principal_ugx: "312500" },
              { cycle_id: "cycle-old", units: 1, principal_ugx: 125000 },
            ],
          };
        if (query.table === "account_closure_requests")
          return { data: [{ id: "closure-1" }], error: null };
        return { count: query.table === "jobs" ? 4 : 7 };
      });
      expect(dataOf(await run("admin_overview_get", {}, db))).toStrictEqual({
        actual_return_required: [{ cycle_id: "cycle-due", name: "June 2026" }],
        pending_applications: 7,
        awaiting_activation: 7,
        oldest_pending_reservation: { hours: 72, age: "3 days", follow_up_due: true },
        active_investments: 7,
        failed_jobs: 4,
        open_cycle: {
          cycle_id: "cycle-open",
          name: "March 2027",
          units_used: 2.5,
          capacity_units: 400,
        },
        reserved_active_principal_ugx: 437500,
        pending_closure_requests: 1,
      });
      expect(rpcs[0].args).toStrictEqual({
        p_admin_id: ADMIN_ID,
        p_admin_aal2: true,
        p_cycle_id: "cycle-due",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists pending closure requests by name and reason, without the partner's email or id", async () => {
    const { db, queries } = recordingDb(() => ({
      data: [
        {
          id: "closure-1",
          user_id: "user-1",
          reason: "",
          requested_at: "2026-12-01T00:00:00Z",
          profiles: { legal_name: "Test Partner", email: "partner@example.test" },
        },
        {
          id: "closure-2",
          user_id: "user-2",
          reason: "Moving abroad",
          requested_at: "2026-12-02T00:00:00Z",
          profiles: [{ legal_name: "Second Partner", email: "second@example.test" }],
        },
      ],
      error: null,
    }));
    const result = await run("admin_closure_requests_list", {}, db);
    expect(queries[0].calls).toContainEqual({ method: "eq", args: ["status", "requested"] });
    expect(dataOf(result)).toStrictEqual({
      items: [
        { closure_id: "closure-1", partner_name: "Test Partner", reason: null },
        { closure_id: "closure-2", partner_name: "Second Partner", reason: "Moving abroad" },
      ],
      next_cursor: null,
    });
    expect(JSON.stringify(result)).not.toContain("example.test");
    expect(
      await run(
        "admin_closure_requests_list",
        {},
        recordingDb(() => ({ data: null, error: { message: "x" } })).db,
      ),
    ).toMatchObject({ ok: false, code: "closure_requests_unavailable", retryable: true });
  });

  it("reports newsletter reading per issue, and per partner by name only", async () => {
    const rows = [
      {
        newsletter_slug: "october-2026",
        partner_id: "00000000-0000-4000-8000-000000000101",
        legal_name: "Synthetic Reader",
        opens: 3,
        first_opened_at: "2026-10-07T10:00:00Z",
        last_opened_at: "2026-10-07T11:00:00Z",
        reached_end_at: "2026-10-07T11:01:00Z",
      },
      {
        newsletter_slug: "october-2026",
        partner_id: "00000000-0000-4000-8000-000000000102",
        legal_name: "Synthetic Unread",
        opens: 0,
        first_opened_at: null,
        last_opened_at: null,
        reached_end_at: null,
      },
    ];
    const { db, rpcs } = recordingDb(() => ({ data: rows, error: null }));
    const all = dataOf(await run("admin_newsletter_reading_report", {}, db)) as {
      items: Data[];
    };
    expect(rpcs[0]).toMatchObject({
      rpc: "newsletter_reading_report",
      args: { p_slugs: ["october-2026", "august-2026"] },
    });
    expect(all.items[0]).toStrictEqual({
      slug: "october-2026",
      title: "Partner Update — October 2026",
      active_partners: 2,
      unique_readers: 1,
      opens: 3,
      reached_end: 1,
    });
    const one = await run(
      "admin_newsletter_reading_report",
      { slug: "october-2026", limit: 1 },
      db,
    );
    expect(dataOf(one)).toMatchObject({
      issue: { slug: "october-2026", unique_readers: 1 },
      items: [
        {
          partner_name: "Synthetic Reader",
          status: "Reached the end",
          opens: 3,
          last_opened_at: "2026-10-07T11:00:00Z",
        },
      ],
      next_cursor: encodeCursor({ offset: 1 }),
    });
    expect(JSON.stringify(one)).not.toContain("00000000-0000-4000-8000");
    expect(
      await run("admin_newsletter_reading_report", { slug: "nope" }, db),
    ).toMatchObject({ ok: false, code: "newsletter_not_found" });
    expect(
      await run(
        "admin_newsletter_reading_report",
        {},
        recordingDb(() => ({ data: null, error: { message: "offline" } })).db,
      ),
    ).toMatchObject({ ok: false, code: "reading_report_unavailable", retryable: true });
  });
});

describe("import, legacy partner and audit tools", () => {
  const batch = (overrides: Data = {}) => ({
    id: UUID,
    source_filename: "ledger-2026.xlsx",
    staged_at: "2026-09-10T09:00:00Z",
    investment_count: 310,
    partner_count: 73,
    status: "staged",
    principal_total_ugx: 956_600_000,
    return_total_ugx: 200_000_000,
    payout_total_ugx: 111_300_000,
    ...overrides,
  });

  it("lists batches and the monthly summaries with the page's columns", async () => {
    const { db, queries } = recordingDb((query) =>
      "table" in query && query.table === "import_batches"
        ? { data: [batch(), batch({ id: "older", status: "accepted" })], error: null }
        : {
            data: [
              {
                id: "s-1",
                month_label: "January 2026",
                entry_count: 12,
                total_investment_ugx: 1,
                partner_return_ugx: 2,
                ourmu_receivable_ugx: 3,
                profit_margin_ugx: 4,
              },
            ],
            error: null,
          },
    );
    const batches = dataOf(await run("admin_imports_list", {}, db)) as { items: Data[] };
    expect(selected(queries[0])).not.toContain("*");
    expect(selected(queries[0])).not.toContain("source_sha256");
    expect(batches.items.map((item) => [item.batch_id, item.can_accept])).toStrictEqual([
      [UUID, true],
      ["older", false],
    ]);
    expect(
      dataOf(await run("admin_imports_list", { view: "monthly_summaries" }, db)),
    ).toStrictEqual({
      items: [
        {
          month: "January 2026",
          entries: 12,
          total_investment_ugx: 1,
          partner_return_ugx: 2,
          ourmu_receivable_ugx: 3,
          profit_margin_ugx: 4,
        },
      ],
      next_cursor: null,
    });
    expect(queries[1].calls).toContainEqual({
      method: "order",
      args: ["month_start", { ascending: true }],
    });
  });

  it("previews an acceptance with the batch's figures and ties the code to the batch's state", async () => {
    const tool = toolNamed("admin_import_accept");
    const input = { batchId: UUID, typedConfirmation: "ACCEPT IMPORT" };
    const preview = async (row: Data | null) => {
      const { db } = recordingDb(() => ({ data: row }));
      return tool.preview!(testContext("admin", { db }), input);
    };
    const first = await preview(batch());
    if (!first.ok) throw new Error("expected a preview");
    for (const text of [
      "ledger-2026.xlsx",
      "310 distinct placements",
      "73 partners",
      "UGX 956,600,000",
      "UGX 200,000,000",
      "UGX 111,300,000",
      "cannot be undone",
    ]) {
      expect(first.data.summary).toContain(text);
    }
    expect(first.data.revision).toMatch(/^[0-9a-f]{64}$/);
    const same = await preview(batch());
    const changed = await preview(batch({ investment_count: 311 }));
    if (!same.ok || !changed.ok) throw new Error("expected previews");
    expect(same.data.revision).toBe(first.data.revision);
    expect(changed.data.revision).not.toBe(first.data.revision);

    expect(await preview(null)).toMatchObject({ ok: false, code: "import_batch_not_found" });
    expect(await preview(batch({ status: "accepted" }))).toMatchObject({
      ok: false,
      code: "import_batch_not_staged",
      message: "Only a staged import can be accepted; this one is accepted.",
    });
  });

  it("accepts with the typed phrase and returns the database's counts", async () => {
    const counts = { profiles_enabled: 73, cycles: 12 };
    const { db, rpcs } = recordingDb(() => ({ data: counts, error: null }));
    expect(
      await run(
        "admin_import_accept",
        { batchId: UUID, typedConfirmation: "ACCEPT IMPORT" },
        db,
      ),
    ).toStrictEqual({
      ok: true,
      message: "Import accepted and reconciled records enabled.",
      data: { batchId: UUID, result: counts },
    });
    expect(rpcs).toStrictEqual([
      {
        rpc: "accept_partner_import",
        args: {
          p_admin_id: ADMIN_ID,
          p_batch_id: UUID,
          p_confirmation: "ACCEPT IMPORT",
          p_admin_aal2: true,
          p_request_id: "request-1",
        },
      },
    ]);
    expect(vi.mocked(revalidatePath).mock.calls.map(([path]) => path)).toStrictEqual([
      "/admin/imports",
      "/admin/partners",
      "/admin/investments",
      "/admin/cycles",
    ]);
    expectNothingWebOnly();
  });

  it("links a legacy partner to a new login, and never without two-factor", async () => {
    const recorded = recordingDb((query) =>
      "rpc" in query
        ? { error: null }
        : { data: { canonical_name: "Legacy Partner", profile_id: null } },
    );
    const createUser = vi.fn(async () => ({ data: { user: { id: "user-1" } }, error: null }));
    const db = { ...recorded.db, auth: { admin: { createUser, listUsers: vi.fn() } } };
    expect(
      await run(
        "admin_legacy_partner_link",
        { partnerId: UUID, email: "Legacy@Example.test", typedConfirmation: "LINK PARTNER" },
        db,
      ),
    ).toStrictEqual({
      ok: true,
      message: "Legacy history linked. No email was sent automatically.",
      data: { partnerId: UUID, userId: "user-1" },
    });
    expect(createUser).toHaveBeenCalledWith({
      email: "legacy@example.test",
      email_confirm: false,
      user_metadata: { legal_name: "Legacy Partner" },
    });
    expect(recorded.rpcs[0].args).toMatchObject({
      p_admin_id: ADMIN_ID,
      p_auth_user_id: "user-1",
      p_email: "legacy@example.test",
      p_phone: "",
      p_confirmation: "LINK PARTNER",
      p_request_id: "request-1",
    });

    const stale = recordingDb();
    expect(
      await claimLegacyPartner(testContext("admin", { db: stale.db, mfa: false }), {
        partnerId: UUID,
        email: "legacy@example.test",
        confirmation: "LINK PARTNER",
      }),
    ).toMatchObject({ ok: false, code: "aal2_required" });
    expect(stale.queries).toStrictEqual([]);
  });

  it("lists the page's audit events without metadata and marks the ones an agent made", async () => {
    const events = Array.from({ length: 3 }, (_, index) => ({
      id: `event-${index}`,
      actor_id: index === 2 ? null : ADMIN_ID,
      action: "cycle.created",
      entity_type: "investment_cycle",
      entity_id: `cycle-${index}`,
      request_id: `request-${index}`,
      created_at: `2026-12-0${index + 1}T00:00:00Z`,
    }));
    vi.mocked(callsForRequests).mockResolvedValue([
      {
        requestId: "request-1",
        callId: "call-1",
        userId: ADMIN_ID,
        clientId: CLIENT_ID,
        clientName: null,
        tool: "admin_cycle_create",
        createdAt: "2026-12-02T00:00:00Z",
      },
    ]);
    const { db, queries } = recordingDb(() => ({ data: events, error: null }));
    const data = dataOf(await run("admin_audit_events_list", { limit: 2 }, db)) as {
      items: Data[];
      next_cursor: string;
    };
    expect(queries[0].calls).toStrictEqual([
      {
        method: "select",
        args: ["id,actor_id,action,entity_type,entity_id,request_id,created_at"],
      },
      { method: "order", args: ["created_at", { ascending: false }] },
      { method: "limit", args: [250] },
    ]);
    expect(callsForRequests).toHaveBeenCalledWith(["request-0", "request-1"]);
    expect(data.items).toHaveLength(2);
    expect(data.items[0]).toMatchObject({ id: "event-0", agent: null });
    expect(data.items[1]).toMatchObject({
      id: "event-1",
      agent: { app: "Unknown app", tool: "admin_cycle_create" },
    });
    expect(data.next_cursor).toBe(encodeCursor({ offset: 2 }));

    vi.mocked(callsForRequests).mockRejectedValue(new Error("store down"));
    const last = dataOf(
      await run("admin_audit_events_list", { cursor: data.next_cursor }, db),
    ) as { items: Data[]; next_cursor: null };
    expect(last.items).toMatchObject([{ id: "event-2", actor_id: null, agent: null }]);
    expect(last.next_cursor).toBeNull();
    expect(
      await run(
        "admin_audit_events_list",
        {},
        recordingDb(() => ({ data: null, error: { message: "x" } })).db,
      ),
    ).toMatchObject({ ok: false, code: "audit_unavailable", retryable: true });
  });
});

describe("newsletter tools", () => {
  it("are partner tools that read no database rows", async () => {
    const forbidden = new Proxy(
      {},
      {
        get() {
          throw new Error("A newsletter tool must not touch the database.");
        },
      },
    );
    for (const role of ["investor", "admin"] as const) {
      const list = dataOf(
        await run("partner_list_newsletters", {}, forbidden, { role }),
      ) as { newsletters: Data[] };
      expect(list.newsletters.map((item) => item.slug)).toStrictEqual([
        "october-2026",
        "august-2026",
      ]);
      expect(Object.keys(list.newsletters[0]).sort()).toStrictEqual([
        "issue_month",
        "slug",
        "summary",
        "title",
      ]);
    }
    expect(toolNamed("partner_list_newsletters").meta.role).toBe("partner");
    expect(toolNamed("partner_get_newsletter").meta.role).toBe("partner");
  });

  it("returns an issue as text with the link for the reader's side of the portal", async () => {
    const partner = dataOf(
      await run("partner_get_newsletter", { slug: "october-2026" }, {}),
    );
    expect(partner.url).toBe("https://portal.example/newsletters/october-2026");
    expect(partner.text).toContain("## By the Numbers");
    expect(partner.text).toContain("[Photo: ");
    const admin = dataOf(
      await run("partner_get_newsletter", { slug: "october-2026" }, {}, { role: "admin" }),
    );
    expect(admin.url).toBe("https://portal.example/admin/newsletters/october-2026");
    expect(admin.text).toBe(partner.text);
    expect(
      await run("partner_get_newsletter", { slug: "december-2031" }, {}),
    ).toMatchObject({ ok: false, code: "newsletter_not_found" });
  });
});
