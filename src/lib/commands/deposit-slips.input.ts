import { z } from "zod";

// Input schemas for the commands in src/lib/commands/deposit-slips.ts. Pure,
// so tool metadata can import them without loading server code.

/** The file types a deposit slip may be (the same list as SLIP_TYPES). */
export const DEPOSIT_SLIP_MIME_TYPES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
] as const;

/** The largest deposit slip, in bytes (2 MiB). */
export const DEPOSIT_SLIP_MAX_BYTES = 2097152;

const investmentId = z
  .uuid()
  .describe("A pending portal reservation (status reserved).");
const slipId = z.uuid().describe("A deposit slip id from the list tool.");
const mime = z
  .enum(DEPOSIT_SLIP_MIME_TYPES)
  .describe("The file's type. HEIC is not accepted.");

/** The deposit slips of one reservation. */
export const depositSlipsInput = z.object({ investmentId });

/** One deposit slip of one reservation. */
export const depositSlipInput = z.object({ investmentId, slipId });

/** Reserve a place for a file that will be sent to the returned upload URL. */
export const reserveDepositSlipInput = z.object({
  investmentId,
  mime,
  bytes: z
    .number()
    .int()
    .min(1)
    .max(DEPOSIT_SLIP_MAX_BYTES)
    .describe("The exact size of the file in bytes, at most 2097152."),
});
export type ReserveDepositSlipInput = z.infer<typeof reserveDepositSlipInput>;

/** Attach a file sent inline. */
export const uploadDepositSlipInput = z.object({
  investmentId,
  mime,
  contentBase64: z
    .string()
    .min(4)
    // 2 MiB of bytes is 2,796,204 base64 characters.
    .max(Math.ceil(DEPOSIT_SLIP_MAX_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .describe(
      "The file's bytes in standard base64, no data: prefix, at most 2 MiB decoded.",
    ),
});
export type UploadDepositSlipInput = z.infer<typeof uploadDepositSlipInput>;
