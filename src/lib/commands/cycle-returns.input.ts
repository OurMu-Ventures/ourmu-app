import { z } from "zod";

// Input and result shapes of the cycle actual return commands. Pure: zod only.

const fromPreview = "From the preview.";

export const cycleReturnPreviewInput = z.object({
  cycleId: z.uuid(),
  actualReturnPercent: z
    .string()
    .describe('Percent, 0 to 1000, up to two decimals, e.g. "27.35".'),
});
export type CycleReturnPreviewInput = z.infer<typeof cycleReturnPreviewInput>;

export const cycleReturnRecordInput = z.object({
  cycleId: z.uuid(),
  actualReturnBps: z.coerce
    .number()
    .int()
    .min(0)
    .max(100_000)
    .describe(fromPreview),
  expectedRevision: z.coerce
    .number()
    .int()
    .min(0)
    .describe("revision from the preview."),
  expectedInvestmentCount: z.coerce
    .number()
    .int()
    .min(0)
    .describe("investmentCount from the preview."),
  expectedPrincipalUgx: z
    .string()
    .trim()
    .regex(/^\d+(?:\.\d{1,8})?$/)
    .describe("principalUgx from the preview, as a string."),
  requestId: z.uuid().describe(fromPreview),
  confirmed: z.literal("yes").describe('Must be "yes".'),
});
export type CycleReturnRecordInput = z.infer<typeof cycleReturnRecordInput>;

/** What the preview shows, and what the save must echo back. */
export type CycleReturnPreview = {
  cycleId: string;
  actualReturnBps: number;
  previousActualReturnBps: number | null;
  revision: number;
  investmentCount: number;
  testInvestmentCount: number;
  principalUgx: number;
  projectedProfitUgx: number;
  actualProfitUgx: number;
  totalValueUgx: number;
  differenceUgx: number;
  lateEntry: boolean;
  requestId: string;
};
