import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

type Op = { m: string; args: unknown[] };

const state = vi.hoisted(() => ({
  send: vi.fn(async () => "resend-1"),
  calls: [] as Array<{ table: string; ops: Op[] }>,
  updates: [] as unknown[],
  upserts: [] as unknown[],
  rpcCalls: [] as unknown[],
  recipientSingle: { id: "e1" } as unknown,
  recipientList: [{ id: "e1", email: "a@example.com" }] as unknown,
  investorId: "u1",
  investmentStatus: "reserved",
  investmentMissing: false,
  investmentError: null as null | { message: string },
  receipt: null as null | Record<string, unknown>,
  receiptError: null as null | { message: string },
  trackingError: null as null | { message: string },
  downloadFile: null as null | { arrayBuffer: () => Promise<ArrayBuffer> },
  agreement: null as null | Record<string, unknown>,
  emailSettings: null as null | Record<string, unknown>,
  agreementError: null as null | { message: string },
  instruction: null as null | Record<string, unknown>,
  originalCycleName: null as null | string,
  investment: null as null | Record<string, unknown>,
  profile: null as null | Record<string, unknown>,
}));

function handle(table: string, ops: Op[]): { data: unknown; error: unknown } {
  state.calls.push({ table, ops });
  const terminal = ops[ops.length - 1]?.m;
  if (table === "account_emails") {
    if (terminal === "maybeSingle")
      return { data: state.recipientSingle, error: null };
    return { data: state.recipientList, error: null };
  }
  if (table === "investment_receipts") {
    if (state.receiptError) return { data: null, error: state.receiptError };
    if (terminal === "maybeSingle") return { data: state.receipt, error: null };
    return { data: state.receipt ? [state.receipt] : [], error: null };
  }
  if (table === "investment_agreements")
    return { data: state.agreement, error: state.agreementError };
  if (table === "maturity_email_settings")
    return { data: state.emailSettings, error: null };
  if (table === "maturity_instructions")
    return { data: state.instruction, error: null };
  if (table === "profiles") return { data: state.profile, error: null };
  if (table === "investments" && state.investment)
    return { data: state.investment, error: null };
  if (table === "investments")
    return {
      data: state.investmentMissing
        ? null
        : {
            investor_id: state.investorId,
            status: state.investmentStatus,
            investment_cycles: state.originalCycleName
              ? { name: state.originalCycleName }
              : null,
          },
      error: state.investmentError,
    };
  if (table === "jobs") {
    if (ops.some((op) => op.m === "update")) {
      state.updates.push(ops.find((op) => op.m === "update")?.args[0]);
      return { data: [{ id: "job-1" }], error: state.trackingError };
    }
    return { data: null, error: null };
  }
  return { data: null, error: null };
}

function builder(table: string, ops: Op[] = []): Record<string, unknown> {
  const next =
    (m: string) =>
    (...args: unknown[]) =>
      builder(table, [...ops, { m, args }]);
  return {
    select: next("select"),
    eq: next("eq"),
    not: next("not"),
    in: next("in"),
    lte: next("lte"),
    order: next("order"),
    limit: next("limit"),
    update: next("update"),
    insert: next("insert"),
    upsert: (...args: unknown[]) => {
      state.upserts.push(args[0]);
      return { data: null, error: null };
    },
    maybeSingle: () => handle(table, [...ops, { m: "maybeSingle", args: [] }]),
    single: () => handle(table, [...ops, { m: "single", args: [] }]),
    then: (resolve: (v: unknown) => unknown) =>
      Promise.resolve(handle(table, ops)).then(resolve),
  };
}

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => builder(table),
    rpc: async (...args: unknown[]) => {
      state.rpcCalls.push(args);
      return { data: 1, error: null };
    },
    storage: {
      from: () => ({
        download: async () =>
          state.downloadFile
            ? { data: state.downloadFile, error: null }
            : { data: null, error: { message: "not found" } },
        upload: async () => ({ error: null }),
      }),
    },
  }),
}));

vi.mock("@/lib/email/send", () => ({
  sendTransactionalEmail: (...args: unknown[]) =>
    (state.send as (...a: unknown[]) => Promise<string>)(...args),
}));

vi.mock("@/lib/env", () => ({
  getPublicEnv: () => ({ NEXT_PUBLIC_APP_URL: "https://example.com" }),
}));

import {
  deliverJobEmail,
  fanOutInvestmentEmails,
  type JobRow,
} from "@/lib/jobs";

function sendEmailJob(
  payload: Record<string, unknown>,
  overrides: Partial<JobRow> = {},
): JobRow {
  return {
    id: "job-1",
    kind: "send_email",
    status: "running",
    claim_token: "test-claim",
    entity_type: "investment",
    entity_id: "inv-1",
    payload,
    attempts: 1,
    max_attempts: 8,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

beforeEach(() => {
  state.calls = [];
  state.updates = [];
  state.upserts = [];
  state.rpcCalls = [];
  state.send.mockClear();
  state.recipientSingle = { id: "e1" };
  state.recipientList = [{ id: "e1", email: "a@example.com" }];
  state.receipt = null;
  state.receiptError = null;
  state.trackingError = null;
  state.downloadFile = null;
  state.agreement = null;
  state.emailSettings = null;
  state.agreementError = null;
  state.instruction = null;
  state.originalCycleName = null;
  state.investment = null;
  state.profile = null;
});

describe("maturity email routing", () => {
  it.each([
    "maturity_notice",
    "maturity_choice_confirmed",
    "maturity_action_needed",
    "maturity_fulfilled",
  ])("expands %s with an atomic database fan-out", async (template) => {
    await fanOutInvestmentEmails(sendEmailJob({ template }));
    expect(state.rpcCalls).toEqual([
      [
        "fan_out_maturity_email",
        {
          p_job_id: "job-1",
          p_action_url: "https://example.com/investments/inv-1",
        },
      ],
    ]);
    expect(state.upserts).toHaveLength(0);
  });

  it.each([
    ["Land and house", "Jane Partner"],
    [null, null],
  ])("sends the notice with investment name %s", async (alias, legalName) => {
    state.profile = legalName ? { legal_name: legalName } : null;
    state.investment = {
      investor_id: "user-1",
      alias,
      principal_ugx: 1_000_000,
      projected_return_ugx: 300_000,
      projected_return_bps: 3000,
      projected_value_ugx: 1_300_000,
      maturity_date: "2026-12-31",
      payout_basis: "projected",
      reported_return_ugx: null,
      reported_payout_ugx: null,
      investment_accounts: { name: "Main Account" },
      investment_cycles: {
        name: "July 2026",
        actual_return_bps: 2500,
        legacy_settlement: false,
      },
    };
    await deliverJobEmail(
      sendEmailJob({
        template: "maturity_notice",
        to: "a@example.com",
        accountEmailId: "e1",
      }),
    );
    const sent = state.send.mock.calls[0] as unknown as [
      { maturityNotice: Record<string, unknown> },
    ];
    expect(sent[0].maturityNotice).toMatchObject({
      partnerName: legalName ?? undefined,
      investmentName: alias ?? undefined,
      cycleTitle: "July 2026 cycle",
      accountName: "Main Account",
    });
  });

  it.each([
    ["maturity_choice_confirmed", { status: "requested" }],
    ["maturity_fulfilled", { status: "fulfilled" }],
    ["maturity_action_needed", { proposed_actual_roi_ugx: 250_000 }],
    ["maturity_action_needed", { proposed_actual_roi_ugx: -1 }],
    ["maturity_action_needed", { resolution_notes: "Call us." }],
    ["maturity_action_needed", {}],
  ])("names the investment in %s (%o)", async (template, instruction) => {
    state.investment = {
      investor_id: "user-1",
      alias: "Land and house",
      principal_ugx: 1_000_000,
      projected_return_ugx: 300_000,
      projected_return_bps: 3000,
      projected_value_ugx: 1_300_000,
      maturity_date: "2026-12-31",
      payout_basis: "projected",
      investment_accounts: { name: "Main Account" },
      investment_cycles: { name: "July 2026", actual_return_bps: 2500 },
    };
    state.instruction = {
      choice: "withdraw_all",
      projected_payout_ugx: 1_250_000,
      projected_reinvest_ugx: 0,
      amount_basis: "actual",
      ...instruction,
    };
    await deliverJobEmail(
      sendEmailJob({ template, to: "a@example.com", accountEmailId: "e1" }),
    );
    const sent = state.send.mock.calls[0] as unknown as [{ detail: string }];
    expect(sent[0].detail).toMatch(
      /^Investment: Land and house, July 2026 cycle\. /,
    );
  });

  it("flags a missed team copy when the selected email is removed", async () => {
    state.recipientSingle = null;
    const job = sendEmailJob({
      template: "maturity_notice",
      to: "removed@example.com",
      accountEmailId: "e1",
      routing: {
        revision: 2,
        cc: ["team@example.com"],
        replyTo: ["team@example.com"],
        teamCopySelected: true,
      },
    });
    await expect(deliverJobEmail(job)).resolves.toBeNull();
    expect(state.updates).toContainEqual({ cc_review_required: true });
    expect(state.send).not.toHaveBeenCalled();
  });
});

describe("send-attempt tracking gate", () => {
  it("blocks the provider send when tracking fails", async () => {
    state.trackingError = { message: "db down" };
    const job = sendEmailJob({
      template: "agreement_ready",
      to: "a@example.com",
    });
    await expect(deliverJobEmail(job)).rejects.toThrow("SEND_TRACKING_FAILED");
    expect(state.send).not.toHaveBeenCalled();
  });

  it("records the first send attempt before delivering", async () => {
    const job = sendEmailJob({
      template: "agreement_ready",
      to: "a@example.com",
    });
    await expect(deliverJobEmail(job)).resolves.toBe("resend-1");
    expect(state.send).toHaveBeenCalledTimes(1);
    expect(state.updates).toHaveLength(1);
    const update = state.updates[0] as Record<string, unknown>;
    expect(update.send_attempts).toBe(1);
    expect(typeof update.first_send_attempt_at).toBe("string");
  });
});

describe("receipt fan-out guard", () => {
  const parent = () =>
    sendEmailJob({
      template: "investment_activated",
      receiptId: "rcpt-missing",
    });

  it("rejects a missing receipt instead of queueing legacy children", async () => {
    state.receipt = null;
    await expect(fanOutInvestmentEmails(parent())).rejects.toThrow(
      "RECEIPT_NOT_FOUND",
    );
    expect(state.upserts).toHaveLength(0);
  });

  it("preserves the receipt id on child deliveries", async () => {
    state.receipt = { id: "rcpt-1" };
    await fanOutInvestmentEmails(parent());
    expect(state.upserts).toHaveLength(1);
    const rows = state.upserts[0] as Array<{
      payload: Record<string, unknown>;
      email_dedupe_key: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].payload.receiptId).toBe("rcpt-1");
    expect(rows[0].email_dedupe_key).toBe("receipt:rcpt-1:e1");
    expect(rows[0].payload.idempotencyKey).toBe("receipt-rcpt-1-e1");
  });

  it("never lets a child delivery with a missing receipt reach the provider", async () => {
    state.receipt = null;
    const job = sendEmailJob({
      template: "investment_activated",
      to: "a@example.com",
      accountEmailId: "e1",
      receiptId: "rcpt-missing",
    });
    await expect(deliverJobEmail(job)).rejects.toThrow("RECEIPT_NOT_FOUND");
    expect(state.send).not.toHaveBeenCalled();
  });

  it("delivers a ready receipt with its PDF attached", async () => {
    state.receipt = {
      id: "rcpt-1",
      investment_id: "inv-1",
      investor_id: "u1",
      source: "bank_activation",
      receipt_number: "OURMU-2026-000007",
      is_test: false,
      partner_name: "Test Partner",
      partner_phone: null,
      company_name: "OurMu Ventures Limited",
      company_address: "Katabbi Town Council, Entebbe, Wakiso",
      amount_ugx: "500000",
      transaction_date: "2026-09-20",
      account_description: "Accounts payable — Test Partner",
      investment_account_name: "School Fees",
      original_investment_id: null,
      pdf_status: "ready",
      pdf_path: "u1/rcpt-1.pdf",
      template_version: "receipt-v1",
    };
    state.downloadFile = {
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    };
    const job = sendEmailJob({
      template: "investment_activated",
      to: "a@example.com",
      accountEmailId: "e1",
      receiptId: "rcpt-1",
    });
    await expect(deliverJobEmail(job)).resolves.toBe("resend-1");
    const calls = state.send.mock.calls as unknown as unknown[][];
    const sent = calls[0]?.[0] as Record<string, unknown>;
    expect(sent.idempotencyKey).toBe("receipt-rcpt-1-e1");
    expect(sent.activationReceipt).toMatchObject({ accountName: "School Fees" });
    expect(state.calls.filter((call) => call.table === "investments")).toHaveLength(0);
    const attachments = sent.attachments as Array<{ filename: string }>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].filename).toBe("OURMU-2026-000007.pdf");
    expect(sent.activationReceipt).toMatchObject({ receiptAttached: true });
    expect(sent.activationReceipt).not.toHaveProperty("agreement");
    expect(sent.activationReceipt).not.toHaveProperty("settlement");
    expect(sent.replyTo).toBeUndefined();
  });

  const reinvestmentReceipt = () => ({
    id: "rcpt-2",
    investment_id: "inv-1",
    investor_id: "u1",
    source: "reinvestment",
    receipt_number: "OURMU-2026-000008",
    partner_name: "Test Partner",
    amount_ugx: "10000000",
    investment_account_name: null,
    original_investment_id: "inv-0",
    pdf_status: "ready",
    pdf_path: "u1/rcpt-2.pdf",
  });
  const reinvestmentJob = () =>
    sendEmailJob({
      template: "investment_activated",
      to: "a@example.com",
      accountEmailId: "e1",
      receiptId: "rcpt-2",
    });
  const sentReceipt = () =>
    (state.send.mock.calls as unknown as unknown[][])[0]?.[0] as Record<
      string,
      unknown
    >;

  it("reports the fulfilment on a reinvestment receipt email", async () => {
    state.receipt = reinvestmentReceipt();
    state.downloadFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
    state.agreement = { pdf_status: "ready", pdf_path: "u1/inv-1.pdf" };
    state.emailSettings = { enabled: true, contacts: ["team@example.com"] };
    state.originalCycleName = "June 2026";
    state.instruction = {
      status: "fulfilled",
      actual_roi_ugx: 2500000,
      actual_payout_ugx: 2500000,
    };
    await expect(deliverJobEmail(reinvestmentJob())).resolves.toBe("resend-1");
    expect(sentReceipt().activationReceipt).toMatchObject({
      isReinvestment: true,
      receiptAttached: true,
      agreement: "ready",
      originalCycleName: "June 2026",
      settlement: {
        returnUgx: "UGX 2,500,000.00",
        payoutUgx: "UGX 2,500,000.00",
      },
    });
    // The partner's reply about the payout reaches the team, as it did on
    // the separate fulfilment notice. The team is not copied.
    expect(sentReceipt().replyTo).toEqual(["team@example.com"]);
    expect(sentReceipt().cc).toBeUndefined();
    expect(sentReceipt().activationReceipt).not.toHaveProperty("replyTo");
    const lookup = state.calls.find(
      (call) => call.table === "maturity_instructions",
    );
    expect(lookup?.ops).toContainEqual({
      m: "eq",
      args: ["fulfilled_investment_id", "inv-1"],
    });
  });

  it("marks a full reinvestment as having no payout", async () => {
    state.receipt = reinvestmentReceipt();
    state.downloadFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
    state.instruction = {
      status: "fulfilled",
      actual_roi_ugx: 2500000,
      actual_payout_ugx: 0,
    };
    await deliverJobEmail(reinvestmentJob());
    expect(sentReceipt().activationReceipt).toMatchObject({
      settlement: { returnUgx: "UGX 2,500,000.00", payoutUgx: "" },
    });
  });

  it("sends an offline reinvestment receipt without settlement details", async () => {
    state.receipt = reinvestmentReceipt();
    state.downloadFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
    await deliverJobEmail(reinvestmentJob());
    expect(sentReceipt().activationReceipt).not.toHaveProperty("settlement");
    expect(sentReceipt().activationReceipt).not.toHaveProperty("agreement");
    expect(sentReceipt().replyTo).toBeUndefined();
  });

  it("says the agreement is still being prepared when its PDF is not ready", async () => {
    state.receipt = reinvestmentReceipt();
    state.downloadFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
    state.agreement = { pdf_status: "pending", pdf_path: null };
    await deliverJobEmail(reinvestmentJob());
    expect(sentReceipt().activationReceipt).toMatchObject({
      agreement: "pending",
    });
  });

  it("tells a legacy activation without a receipt about its agreement", async () => {
    state.receipt = null;
    state.agreement = { pdf_status: "ready", pdf_path: "u1/inv-1.pdf" };
    const job = sendEmailJob({
      template: "investment_activated",
      to: "a@example.com",
      accountEmailId: "e1",
    });
    await expect(deliverJobEmail(job)).resolves.toBe("resend-1");
    expect(sentReceipt().activationReceipt).toMatchObject({
      agreement: "ready",
      receiptAttached: false,
    });
    expect(sentReceipt().attachments).toBeUndefined();
  });

  it("freezes what the email says before the first provider attempt", async () => {
    state.receipt = reinvestmentReceipt();
    state.downloadFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
    state.agreement = { pdf_status: "pending", pdf_path: null };
    state.instruction = {
      status: "fulfilled",
      actual_roi_ugx: 2500000,
      actual_payout_ugx: 2500000,
    };
    await deliverJobEmail(reinvestmentJob());
    const tracked = state.updates[0] as { payload: Record<string, unknown> };
    expect(tracked.payload.activation).toEqual({
      receiptAttached: true,
      agreement: "pending",
      settlement: {
        returnUgx: "UGX 2,500,000.00",
        payoutUgx: "UGX 2,500,000.00",
      },
    });
  });

  it("repeats the first attempt's message on a retry with the same key", async () => {
    state.receipt = reinvestmentReceipt();
    state.downloadFile = { arrayBuffer: async () => new Uint8Array([1]).buffer };
    // Everything has changed since the first attempt.
    state.agreement = { pdf_status: "ready", pdf_path: "u1/inv-1.pdf" };
    state.originalCycleName = "June 2026";
    state.emailSettings = { enabled: true, contacts: ["new@example.com"] };
    const job = sendEmailJob({
      template: "investment_activated",
      to: "a@example.com",
      accountEmailId: "e1",
      receiptId: "rcpt-2",
      activation: {
        receiptAttached: false,
        agreement: "pending",
        settlement: { returnUgx: "UGX 1.00", payoutUgx: "" },
        replyTo: ["team@example.com"],
      },
    });
    await deliverJobEmail(job);
    expect(sentReceipt().activationReceipt).toMatchObject({
      receiptAttached: false,
      agreement: "pending",
      settlement: { returnUgx: "UGX 1.00", payoutUgx: "" },
    });
    expect(sentReceipt().activationReceipt).not.toHaveProperty(
      "originalCycleName",
    );
    expect(sentReceipt().attachments).toBeUndefined();
    expect(sentReceipt().replyTo).toEqual(["team@example.com"]);
    expect(
      state.calls.filter((call) => call.table === "investment_agreements"),
    ).toHaveLength(0);
  });

  it("delivers without the attachment once receipt generation has failed for good", async () => {
    state.receipt = { ...reinvestmentReceipt(), pdf_status: "failed", pdf_path: null };
    state.instruction = {
      status: "fulfilled",
      actual_roi_ugx: 2500000,
      actual_payout_ugx: 2500000,
    };
    const job = sendEmailJob({
      template: "investment_activated",
      to: "a@example.com",
      accountEmailId: "e1",
      receiptId: "rcpt-2",
      receiptPending: true,
    });
    await expect(deliverJobEmail(job)).resolves.toBe("resend-1");
    expect(sentReceipt().attachments).toBeUndefined();
    expect(sentReceipt().idempotencyKey).toBe("receipt-rcpt-2-e1");
    expect(sentReceipt().activationReceipt).toMatchObject({
      receiptAttached: false,
      receiptNumber: "OURMU-2026-000008",
      settlement: {
        returnUgx: "UGX 2,500,000.00",
        payoutUgx: "UGX 2,500,000.00",
      },
    });
  });

  it("still waits for the receipt on an ordinary delivery", async () => {
    state.receipt = { ...reinvestmentReceipt(), pdf_status: "pending", pdf_path: null };
    await expect(deliverJobEmail(reinvestmentJob())).rejects.toThrow(
      "RECEIPT_NOT_READY",
    );
    expect(state.send).not.toHaveBeenCalled();
  });

  it("keeps the receipt's dedupe key on a fallback fan-out", async () => {
    state.receipt = { id: "rcpt-2" };
    await fanOutInvestmentEmails(
      sendEmailJob({
        template: "investment_activated",
        receiptId: "rcpt-2",
        receiptPending: true,
      }),
    );
    const rows = state.upserts[0] as Array<{
      payload: Record<string, unknown>;
      email_dedupe_key: string;
    }>;
    expect(rows[0].payload.receiptPending).toBe(true);
    expect(rows[0].email_dedupe_key).toBe("receipt:rcpt-2:e1");
  });

  it("retries instead of sending when the agreement lookup fails", async () => {
    state.receipt = reinvestmentReceipt();
    state.agreementError = { message: "db down" };
    await expect(deliverJobEmail(reinvestmentJob())).rejects.toThrow(
      "AGREEMENT_LOOKUP_FAILED",
    );
    expect(state.send).not.toHaveBeenCalled();
  });
});

describe("stale reservation safety", () => {
  it.each(["active", "cancelled", "expired"])(
    "rejects %s reservation notices before fanout",
    async (status) => {
      state.investmentStatus = status;
      try {
        await expect(
          deliverJobEmail(sendEmailJob({ template: "reservation_created" })),
        ).rejects.toThrow("STALE_RESERVATION");
        expect(state.send).not.toHaveBeenCalled();
        expect(state.upserts).toHaveLength(0);
      } finally {
        state.investmentStatus = "reserved";
      }
    },
  );
});

describe("reservation lookup outcomes", () => {
  it("rejects a missing investment without creating or sending emails", async () => {
    state.investmentMissing = true;
    try {
      await expect(
        deliverJobEmail(sendEmailJob({ template: "reservation_created" })),
      ).rejects.toThrow("RESERVATION_NOT_FOUND");
      expect(state.send).not.toHaveBeenCalled();
      expect(state.upserts).toHaveLength(0);
    } finally {
      state.investmentMissing = false;
    }
  });
  it("preserves transient lookup errors for retry", async () => {
    state.investmentError = { message: "temporary database failure" };
    try {
      await expect(
        deliverJobEmail(sendEmailJob({ template: "reservation_created" })),
      ).rejects.toThrow("RESERVATION_LOOKUP_FAILED");
      expect(state.send).not.toHaveBeenCalled();
    } finally {
      state.investmentError = null;
    }
  });
});
