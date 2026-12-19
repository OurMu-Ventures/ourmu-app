import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { needsReconciliation } from "@/lib/jobs";
import { renderTransactionalEmail } from "@/lib/email/template";
import { formatUgxExact } from "@/lib/receipts/format";

describe("investment receipt email", () => {
  it("renders a themed bank activation with receipt number and amount", () => {
    const email = renderTransactionalEmail({
      template: "investment_activated",
      activationReceipt: {
        partnerName: "Amina Nakato",
        amountUgx: formatUgxExact("125000"),
        receiptNumber: "OURMU-2026-000001",
        isReinvestment: false,
        actionUrl: "https://example.com/investments/abc",
      },
    });
    expect(email.subject).toContain("active");
    expect(email.html).toContain("background:#f4f7f6");
    expect(email.html).toContain("OURMU VENTURES");
    expect(email.html).toContain("Amina Nakato");
    expect(email.html).toContain("OURMU-2026-000001");
    expect(email.html).toContain("UGX 125,000.00");
    expect(email.html).toContain("Investment Receipt");
    expect(email.html).toContain("background:#176b5b");
    expect(email.html).toContain("View investment");
  });

  it("uses distinct reinvestment wording with the source reference", () => {
    const email = renderTransactionalEmail({
      template: "investment_activated",
      activationReceipt: {
        partnerName: "Joint A and B",
        amountUgx: formatUgxExact("1625000.50"),
        receiptNumber: "OURMU-2026-000002",
        isReinvestment: true,
        originalCycleName: "June 2026",
        actionUrl: "https://example.com/investments/xyz",
      },
    });
    expect(email.subject).toBe("Your OURMU reinvestment is active");
    expect(email.html).toContain("Reinvestment Receipt");
    expect(email.html).toContain("transferred from your matured investment");
    expect(email.html).toContain("from your matured June 2026 investment");
    expect(email.html).toContain("UGX 1,625,000.50");
    expect(email.html).not.toContain("paid out");
    expect(email.html).not.toContain("signed agreement");
  });

  it("reports the payout when the receipt is the only fulfilment email", () => {
    const email = renderTransactionalEmail({
      template: "investment_activated",
      activationReceipt: {
        partnerName: "Joint A and B",
        amountUgx: formatUgxExact("10000000"),
        receiptNumber: "OURMU-2026-000003",
        isReinvestment: true,
        originalCycleName: "June 2026",
        settlement: {
          returnUgx: formatUgxExact("2500000"),
          payoutUgx: formatUgxExact("2500000"),
        },
        agreement: "ready",
        actionUrl: "https://example.com/investments/xyz",
      },
    });
    const sentence =
      "Your matured investment returned UGX 2,500,000.00. UGX 2,500,000.00 was paid out to you and UGX 10,000,000.00 was reinvested.";
    const text = "text" in email ? email.text : undefined;
    expect(email.html).toContain(sentence);
    expect(text).toContain(sentence);
    expect(email.html).toContain(
      "is attached to this email and available from your investment page. Your signed agreement can be downloaded from your investment page.",
    );
    expect(text).toContain("signed agreement");
  });

  it("says nothing was paid out when the whole value was reinvested", () => {
    const email = renderTransactionalEmail({
      template: "investment_activated",
      activationReceipt: {
        amountUgx: formatUgxExact("12500000"),
        isReinvestment: true,
        settlement: { returnUgx: formatUgxExact("2500000"), payoutUgx: "" },
      },
    });
    expect(email.html).toContain(
      "Your matured investment returned UGX 2,500,000.00. The full value of UGX 12,500,000.00 was reinvested and nothing was paid out.",
    );
  });

  it("does not promise an attachment or agreement that is not ready", () => {
    const email = renderTransactionalEmail({
      template: "investment_activated",
      activationReceipt: {
        amountUgx: formatUgxExact("125000"),
        receiptNumber: "OURMU-2026-000004",
        receiptAttached: false,
        agreement: "pending",
      },
    });
    expect(email.html).not.toContain("is attached");
    expect(email.html).not.toContain("can be downloaded");
    expect(email.html).toContain(
      "Investment Receipt <strong>OURMU-2026-000004</strong> is being prepared and will be available from your investment page. Your signed agreement is being prepared and will be available from your investment page.",
    );
  });

  it("keeps new-investment wording free of settlement details", () => {
    const email = renderTransactionalEmail({
      template: "investment_activated",
      activationReceipt: {
        amountUgx: formatUgxExact("125000"),
        settlement: { returnUgx: "UGX 1.00", payoutUgx: "UGX 1.00" },
      },
    });
    expect(email.subject).toBe("Your OURMU investment is active");
    expect(email.html).not.toContain("matured investment returned");
  });
});

describe("receipt amount formatting", () => {
  it("preserves fractional precision without silent rounding", () => {
    expect(formatUgxExact("125000")).toBe("UGX 125,000.00");
    expect(formatUgxExact("125000.5")).toBe("UGX 125,000.50");
    expect(formatUgxExact("100.12345678")).toBe("UGX 100.12345678");
    expect(formatUgxExact("62500000")).toBe("UGX 62,500,000.00");
  });
});

describe("idempotency reconciliation guard", () => {
  const HOUR = 60 * 60 * 1000;
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();

  it("stays retryable when no provider send was ever attempted", () => {
    expect(
      needsReconciliation({ firstSendAttemptAt: null, nowMs: now }),
    ).toBe(false);
    expect(
      needsReconciliation({
        firstSendAttemptAt: iso(now - 48 * HOUR),
        providerMessageId: "resend-123",
        nowMs: now,
      }),
    ).toBe(false);
  });

  it("stays retryable after a recent ambiguous send", () => {
    expect(
      needsReconciliation({
        firstSendAttemptAt: iso(now - HOUR),
        nowMs: now,
      }),
    ).toBe(false);
  });

  it("blocks only genuinely ambiguous sends past the 24h window", () => {
    expect(
      needsReconciliation({
        firstSendAttemptAt: iso(now - 25 * HOUR),
        nowMs: now,
      }),
    ).toBe(true);
  });
});
