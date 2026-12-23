import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  CONFIRMATION_FIELD,
  IDEMPOTENCY_KEY_FIELD,
  confirmationInputSchema,
  defineToolMeta,
  idempotencyKeySchema,
  toolAnnotations,
  toolMetaProblems,
  type ToolMeta,
} from "@/lib/mcp/types";

function meta(overrides: Partial<ToolMeta> = {}): ToolMeta {
  return {
    name: "partner_portfolio_get",
    role: "partner",
    kind: "read",
    critical: false,
    emailCount: 0,
    title: "Portfolio",
    description: "Shows the partner's investments.",
    inputSchema: z.object({}),
    ...overrides,
  };
}

describe("toolMetaProblems()", () => {
  it("accepts a valid read tool and a valid critical write tool", () => {
    expect(toolMetaProblems(meta())).toStrictEqual([]);
    expect(
      toolMetaProblems(
        meta({
          name: "admin_bank_instructions_update",
          role: "admin",
          kind: "write",
          critical: true,
          emailCount: 2,
          destructive: true,
          inputSchema: z.object({ account_number: z.string() }),
        }),
      ),
    ).toStrictEqual([]);
  });

  it("rejects names that are not partner_* or admin_* lower snake case", () => {
    for (const name of [
      "portfolio_get",
      "Partner_portfolio_get",
      "partner_",
      "partner__get",
      "partner-portfolio",
      "investor_portfolio_get",
      `partner_${"a".repeat(64)}`,
    ]) {
      expect(toolMetaProblems(meta({ name })), name).toHaveLength(1);
    }
  });

  it("rejects a name that does not match the role", () => {
    expect(toolMetaProblems(meta({ name: "admin_portfolio_get" }))).toStrictEqual([
      "name must start with partner_",
    ]);
  });

  it("rejects a missing title, a missing description and a long description", () => {
    expect(toolMetaProblems(meta({ title: " " }))).toStrictEqual(["title is required"]);
    expect(toolMetaProblems(meta({ description: "" }))).toStrictEqual([
      "description is required",
    ]);
    expect(toolMetaProblems(meta({ description: "a".repeat(300) }))).toStrictEqual([]);
    expect(toolMetaProblems(meta({ description: "a".repeat(301) }))).toStrictEqual([
      "description is longer than 300 characters",
    ]);
  });

  it("rejects an impossible email count", () => {
    for (const emailCount of [-1, 1.5, 51, Number.NaN]) {
      expect(
        toolMetaProblems(meta({ kind: "write", emailCount })),
        String(emailCount),
      ).toStrictEqual(["emailCount must be a whole number from 0 to 50"]);
    }
    expect(toolMetaProblems(meta({ kind: "write", emailCount: 50 }))).toStrictEqual([]);
  });

  it("rejects a read tool that is critical, sends email or destroys data", () => {
    expect(
      toolMetaProblems(meta({ critical: true, emailCount: 1, destructive: true })),
    ).toStrictEqual([
      "a read tool cannot be critical",
      "a read tool cannot send email",
      "a read tool cannot be destructive",
    ]);
  });

  it("keeps the wrapper's own arguments out of the input schema", () => {
    expect(
      toolMetaProblems(
        meta({
          kind: "write",
          inputSchema: z.object({
            [IDEMPOTENCY_KEY_FIELD]: z.string(),
            [CONFIRMATION_FIELD]: z.string(),
          }),
        }),
      ),
    ).toStrictEqual([
      "inputSchema must not declare idempotency_key",
      "inputSchema must not declare confirmation",
    ]);
  });
});

describe("defineToolMeta()", () => {
  it("returns valid metadata unchanged", () => {
    const valid = meta();
    expect(defineToolMeta(valid)).toBe(valid);
  });

  it("throws with the tool's name and every problem", () => {
    expect(() =>
      defineToolMeta(meta({ title: "", critical: true })),
    ).toThrow(
      "Tool partner_portfolio_get: title is required; a read tool cannot be critical.",
    );
  });
});

describe("toolAnnotations()", () => {
  it("marks a read tool read-only and idempotent", () => {
    expect(toolAnnotations(meta())).toStrictEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("marks a write tool by what it declares", () => {
    expect(toolAnnotations(meta({ kind: "write" }))).toStrictEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    expect(
      toolAnnotations(meta({ kind: "write", destructive: true, idempotent: true })),
    ).toStrictEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });
});

describe("the arguments the wrapper adds", () => {
  it("accepts ordinary idempotency keys only", () => {
    for (const key of ["a1b2c3d4", "0b9f6c1e-5a55-4e6e-9d39-2f3a1c1f7a10", "run:42.step-1"]) {
      expect(idempotencyKeySchema.safeParse(key).success, key).toBe(true);
    }
    for (const key of ["short", "has space 1", "a".repeat(201), "key/with/slash", ""]) {
      expect(idempotencyKeySchema.safeParse(key).success, key).toBe(false);
    }
  });

  it("accepts a confirmation id with an eight-digit code only", () => {
    const id = "0b9f6c1e-5a55-4e6e-9d39-2f3a1c1f7a10";
    expect(confirmationInputSchema.safeParse({ id, code: "01234567" }).success).toBe(true);
    for (const value of [
      { id, code: "1234567" },
      { id, code: "123456789" },
      { id, code: "1234567a" },
      { id, code: " 1234567" },
      { id: "not-a-uuid", code: "12345678" },
      { code: "12345678" },
    ]) {
      expect(confirmationInputSchema.safeParse(value).success).toBe(false);
    }
  });
});
