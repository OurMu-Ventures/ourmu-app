import { z } from "zod";

// Input schemas for the commands in src/lib/commands/receipts.ts. Pure, so
// tool metadata can import them without loading server code.

/** Issue (if needed) and open the receipt of one of the caller's investments. */
export const issueReceiptInput = z.object({
  investmentId: z.uuid().describe("One of the caller's own investments."),
});

/** One receipt, by its id. */
export const receiptDocumentInput = z.object({
  receiptId: z
    .uuid()
    .describe("The receipt id an investment record shows (receipt.id)."),
});
