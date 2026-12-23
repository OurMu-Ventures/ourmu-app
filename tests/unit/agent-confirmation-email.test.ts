import { describe, expect, it } from "vitest";

import { renderTransactionalEmail } from "@/lib/email/template";

const confirmation = {
  code: "04827193",
  summary:
    "Replace the receiving bank instructions shown to every partner.\n\nNow:\nOld Bank · OURMU <Ventures> · 111\n\nNew:\nNew Bank · OURMU Ventures · 222",
  clientName: 'Claude <script>alert("x")</script>',
  expiresInMinutes: 10,
  manageUrl: "https://partners.example.org/profile",
};

describe("agent confirmation code email", () => {
  const email = renderTransactionalEmail({
    template: "agent_confirmation_code",
    agentConfirmation: confirmation,
  });

  it("keeps the code out of the subject", () => {
    expect(email.subject).toBe("Your OURMU confirmation code");
    expect(email.subject).not.toContain(confirmation.code);
  });

  it("shows the code, the exact change and how long the code lasts", () => {
    expect(email.html).toContain(confirmation.code);
    expect(email.html).toContain("Replace the receiving bank instructions");
    expect(email.html).toContain("New Bank · OURMU Ventures · 222");
    expect(email.html).toContain("expires in 10 minutes");
    expect(email.html).toContain("works once, only for this exact change");
  });

  it("tells someone who did not ask how to remove the agent", () => {
    expect(email.html).toContain("If you did not ask for this, do not share the code");
    expect(email.html).toContain('href="https://partners.example.org/profile"');
    expect(email.html).toContain("OURMU staff will never ask you for this code");
  });

  it("escapes the summary and the app's self-chosen name", () => {
    expect(email.html).not.toContain("<script>");
    expect(email.html).toContain("&lt;script&gt;");
    expect(email.html).toContain("OURMU &lt;Ventures&gt;");
  });

  it("has a plain-text version with the same facts", () => {
    expect("text" in email && email.text).toContain(`Code: ${confirmation.code}`);
    expect("text" in email && email.text).toContain(confirmation.summary);
    expect("text" in email && email.text).toContain(confirmation.manageUrl);
  });

  it("says one minute in the singular", () => {
    const short = renderTransactionalEmail({
      template: "agent_confirmation_code",
      agentConfirmation: { ...confirmation, expiresInMinutes: 1 },
    });
    expect(short.html).toContain("expires in 1 minute.");
  });

  it("cannot be rendered without its content", () => {
    expect(() =>
      renderTransactionalEmail({ template: "agent_confirmation_code" }),
    ).toThrow("agent_confirmation_code needs agentConfirmation");
  });
});
