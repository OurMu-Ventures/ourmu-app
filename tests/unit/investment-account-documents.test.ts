import { mkdir, writeFile } from "node:fs/promises";
import { PDFPage } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
vi.mock("server-only", () => ({}));
import { buildAgreementPdf } from "@/lib/agreements/pdf";
import { buildReceiptPdf } from "@/lib/receipts/pdf";
import { investmentAccountLabel } from "@/lib/investment-account-context";
import { maturityNoticeDetail } from "@/lib/maturity";
import { renderTransactionalEmail } from "@/lib/email/template";

const accountId = "12345678-1234-4234-8234-123456789012";
describe("readable investment account evidence", () => {
  it("uses the name and a stable short reference", () => {
    expect(investmentAccountLabel("School Fees", accountId)).toBe(
      "School Fees (ref 12345678)",
    );
  });
  it("renders long account names on new agreement and receipt PDFs", async () => {
    const label = investmentAccountLabel(
      "Education Épargne " + "W".repeat(60),
      accountId,
    );
    const drawText = vi.spyOn(PDFPage.prototype, "drawText");
    const agreement = await buildAgreementPdf({
      title: "Investment Agreement",
      template: "The agreed projected rate is {{PROJECTED_RETURN_RATE}}.",
      investorName: "Test Partner",
      investorEmail: "partner@test.local",
      investmentAccountLabel: label,
      units: 2,
      principalUgx: 250000,
      projectedReturnBps: 2500,
      projectedReturnUgx: 62500,
      projectedValueUgx: 312500,
      maturityDate: "2027-05-31",
      acceptedAt: "2026-11-13T12:00:00Z",
    });
    try {
      const lines = drawText.mock.calls.map(([line]) => line);
      expect(lines).toContain("Projected return (25%): UGX 62,500");
      expect(lines).toContain("The agreed projected rate is 25%.");
    } finally {
      drawText.mockRestore();
    }
    const receipt = await buildReceiptPdf({
      title: "Investment Receipt",
      receiptNumber: "TEST-2026-000001",
      partnerName: "Test Partner",
      companyName: "OurMu Ventures",
      companyAddress: "Kampala",
      accountDescription: `Accounts payable - Test Partner | Investment account: ${label}`,
      amountUgx: 250000,
      transactionDate: "13 Nov 2026",
      isTest: true,
    });
    expect(agreement.bytes.length).toBeGreaterThan(5000);
    expect(receipt.bytes.length).toBeGreaterThan(5000);
    await mkdir("tmp/pdfs", { recursive: true });
    await writeFile("tmp/pdfs/account-agreement.pdf", agreement.bytes);
    await writeFile("tmp/pdfs/account-receipt.pdf", receipt.bytes);
  });
  it("names the account in both plain-text and HTML maturity notices", () => {
    const notice = {
      accountName: "School Fees <family>",
      principalUgx: 250000,
      projectedReturnUgx: 75000,
      projectedValueUgx: 325000,
      projectedPercent: 30,
      maturityDate: "31 May 2027",
      payoutDate: "15 Jun 2027",
    };
    const detail = maturityNoticeDetail(notice);
    const email = renderTransactionalEmail({
      template: "maturity_notice",
      maturityNotice: notice,
      detail,
    });
    expect("text" in email ? email.text : undefined).toContain("Investment account: School Fees <family>");
    expect(email.html).toContain("School Fees &lt;family&gt;");
    expect(email.html).not.toContain("School Fees <family>");
  });
  it("names the partner and the investment in maturity notices", () => {
    const render = (names: {
      partnerName?: string;
      investmentName?: string;
      cycleTitle?: string;
    }) => {
      const notice = {
        ...names,
        principalUgx: 250000,
        projectedReturnUgx: 75000,
        projectedValueUgx: 325000,
        projectedPercent: 30,
        maturityDate: "31 May 2027",
        payoutDate: "15 Jun 2027",
      };
      const email = renderTransactionalEmail({
        template: "maturity_notice",
        maturityNotice: notice,
        detail: maturityNoticeDetail(notice),
      });
      return {
        subject: email.subject,
        html: email.html,
        text: "text" in email ? email.text : "",
      };
    };

    const named = render({
      partnerName: "Jane <Partner>",
      investmentName: "Land & <house>",
      cycleTitle: "December 2026 cycle",
    });
    expect(named.subject).toBe(
      "Your OURMU investment (Land & <house>) has matured — choose what happens next",
    );
    expect(named.html).toContain("Hello Jane &lt;Partner&gt; 👋");
    expect(named.html).toContain(
      "Your OURMU investment, <strong>Land &amp; &lt;house&gt;</strong>, matured on 31 May 2027",
    );
    expect(named.html).toContain("Cycle: <strong>December 2026 cycle</strong>");
    expect(named.html).not.toContain("<house>");
    expect(named.text).toContain("Hello Jane <Partner>.");
    expect(named.text).toContain(
      "Your OURMU investment (Land & <house>, December 2026 cycle) of",
    );

    const unnamed = render({ cycleTitle: "December 2026 cycle" });
    expect(unnamed.subject).toContain("(December 2026 cycle)");
    expect(unnamed.html).toContain("Hello Partner 👋");
    expect(unnamed.html).toContain(
      "Your OURMU investment, <strong>December 2026 cycle</strong>, matured",
    );
    expect(unnamed.html).not.toContain("Cycle: <strong>");

    const bare = render({});
    expect(bare.subject).toBe(
      "Your OURMU investment has matured — choose what happens next",
    );
    expect(bare.html).toContain("Your OURMU investment matured on");
    expect(bare.text).toContain("Your OURMU investment of");
  });
});
