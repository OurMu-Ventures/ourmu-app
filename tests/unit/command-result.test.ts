import { describe, expect, it } from "vitest";

import {
  EFFECT_SIGN_OUT_EVERYWHERE,
  fail,
  ok,
  toActionState,
  withoutWebOnly,
} from "@/lib/commands/result";

const sensitiveAction = {
  url: "https://partners.example.test/apply/token",
  label: "Copy invitation link",
};

describe("ok()", () => {
  it("builds a success with no data", () => {
    expect(ok("Saved.")).toStrictEqual({
      ok: true,
      message: "Saved.",
      data: undefined,
    });
  });

  it("carries the data the wrapper needs", () => {
    expect(ok("Allocated.", { depositId: "d-1" })).toStrictEqual({
      ok: true,
      message: "Allocated.",
      data: { depositId: "d-1" },
    });
  });

  it("carries GUI-only values and effects only when given", () => {
    const effects = [EFFECT_SIGN_OUT_EVERYWHERE];
    const result = ok("Closed.", null, {
      webOnly: { sensitiveAction },
      effects,
    });
    expect(result).toStrictEqual({
      ok: true,
      message: "Closed.",
      data: null,
      webOnly: { sensitiveAction },
      effects: ["sign_out_everywhere"],
    });
    expect(result.effects).not.toBe(effects);
    expect(ok("Saved.", 1, { effects: [] })).toStrictEqual({
      ok: true,
      message: "Saved.",
      data: 1,
    });
  });
});

describe("fail()", () => {
  it("builds a failure with only the keys that were given", () => {
    expect(fail("invalid_input", "Check the amount.")).toStrictEqual({
      ok: false,
      code: "invalid_input",
      message: "Check the amount.",
    });
    expect(
      fail("unavailable", "Try again shortly.", {
        fieldErrors: { amount: ["Too low"] },
        reference: "req-1",
        retryable: true,
      }),
    ).toStrictEqual({
      ok: false,
      code: "unavailable",
      message: "Try again shortly.",
      fieldErrors: { amount: ["Too low"] },
      reference: "req-1",
      retryable: true,
    });
    expect(fail("failed", "No.", { retryable: false })).toStrictEqual({
      ok: false,
      code: "failed",
      message: "No.",
    });
  });
});

describe("toActionState()", () => {
  it("maps a success to the legacy shape without extra keys", () => {
    expect(toActionState(ok("Saved.", { id: "1" }))).toStrictEqual({
      ok: true,
      message: "Saved.",
    });
  });

  it("keeps the sensitive action for the GUI", () => {
    expect(
      toActionState(ok("Invited.", null, { webOnly: { sensitiveAction } })),
    ).toStrictEqual({ ok: true, message: "Invited.", sensitiveAction });
  });

  it("maps a failure to message and field errors only", () => {
    expect(
      toActionState(fail("invalid_input", "Check the form.")),
    ).toStrictEqual({ ok: false, message: "Check the form." });
    expect(
      toActionState(
        fail("invalid_input", "Check the form.", {
          fieldErrors: { phone: ["Enter a phone number"] },
          reference: "req-9",
          retryable: true,
        }),
      ),
    ).toStrictEqual({
      ok: false,
      message: "Check the form.",
      fieldErrors: { phone: ["Enter a phone number"] },
    });
  });
});

describe("withoutWebOnly()", () => {
  it("removes GUI-only values and nothing else", () => {
    const result = ok("Invited.", { invitationId: "i-1" }, {
      webOnly: { sensitiveAction },
      effects: ["x"],
    });
    const safe = withoutWebOnly(result);
    expect(safe).toStrictEqual({
      ok: true,
      message: "Invited.",
      data: { invitationId: "i-1" },
      effects: ["x"],
    });
    expect(JSON.stringify(safe)).not.toContain("apply/token");
    expect(result.webOnly).toStrictEqual({ sensitiveAction });
  });

  it("returns failures and plain successes unchanged", () => {
    const failure = fail("not_found", "Nothing there.");
    expect(withoutWebOnly(failure)).toBe(failure);
    const plain = ok("Saved.");
    expect(withoutWebOnly(plain)).toBe(plain);
  });
});
