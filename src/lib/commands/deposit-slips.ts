import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import type { AdminCtx, InvestorCtx } from "@/lib/commands/context";
import { fail, ok, type CommandResult } from "@/lib/commands/result";
import { SLIP_TYPES, validateDepositSlip } from "@/lib/deposit-slip-validation";
import type { DepositSlip } from "@/lib/deposit-slips";

import type {
  ReserveDepositSlipInput,
  UploadDepositSlipInput,
} from "@/lib/commands/deposit-slips.input";

export {
  depositSlipInput,
  depositSlipsInput,
  reserveDepositSlipInput,
  uploadDepositSlipInput,
} from "@/lib/commands/deposit-slips.input";

// Commands behind src/actions/deposit-slips.ts. A deposit slip is an optional
// photo or PDF a partner attaches to a pending portal reservation.

// The deposit slip tables are not in the generated types yet, so they are
// reached through an untyped view of the same service-role client.
type SlipDb = SupabaseClient;

const SLIP_COLUMNS =
  "id,investment_id,investor_id,path,mime,bytes,state,created_at,expires_at";

const OWN = Symbol("the caller's own reservations");
const ANY = Symbol("any partner's reservation");
/** Whose reservations a call may touch. Partner tools never pass one. */
export type ReservationScope = typeof OWN | typeof ANY;

/**
 * For an administrator: any partner's reservation. It takes the administrator
 * context as proof, so a partner call cannot ask for it.
 */
export function anyReservation(ctx: AdminCtx): ReservationScope {
  void ctx;
  return ANY;
}

const UNAVAILABLE = fail("reservation_unavailable", "Reservation unavailable.");

/** PostgREST's answer to `.single()` when no row matches: not a failed read. */
const NO_ROW = "PGRST116";
const readFailed = (error: { code?: string } | null) =>
  Boolean(error && error.code !== NO_ROW);

/**
 * "open" when the investment is a pending portal reservation the caller may
 * work with: their own, or anyone's for an administrator. "unknown" when the
 * database could not say.
 */
async function reservationState(
  db: SlipDb,
  ctx: InvestorCtx,
  investmentId: string,
  scope: ReservationScope,
): Promise<"open" | "closed" | "unknown"> {
  let query = db
    .from("investments")
    .select("id,status,investor_id,record_origin")
    .eq("id", investmentId);
  if (scope !== ANY) query = query.eq("investor_id", ctx.userId);
  const { data, error } = await query.single();
  if (readFailed(error)) return "unknown";
  return data &&
    data.status === "reserved" &&
    data.record_origin === "portal" &&
    (scope === ANY || data.investor_id === ctx.userId)
    ? "open"
    : "closed";
}

async function reservationOpen(
  ...args: Parameters<typeof reservationState>
): Promise<boolean> {
  return (await reservationState(...args)) === "open";
}

/** The ready, unexpired deposit slips of a reservation, oldest first. */
export async function listDepositSlips(
  ctx: InvestorCtx,
  input: { investmentId: string },
  scope: ReservationScope = OWN,
): Promise<CommandResult<{ slips: DepositSlip[] }>> {
  const db = ctx.db as unknown as SlipDb;
  if (!(await reservationOpen(db, ctx, input.investmentId, scope)))
    return UNAVAILABLE;
  const { data, error } = await db
    .from("deposit_slips")
    .select(SLIP_COLUMNS)
    .eq("investment_id", input.investmentId)
    .eq("state", "ready")
    .gt("expires_at", new Date().toISOString())
    .order("created_at");
  if (error)
    return fail("attachments_unavailable", "Could not load attachments.", {
      retryable: true,
    });
  return ok("Deposit slips.", { slips: (data ?? []) as DepositSlip[] });
}

function ceilingBytes() {
  const ceiling = Number(process.env.DEPOSIT_SLIPS_MAX_BYTES ?? 209715200);
  return Number.isSafeInteger(ceiling) && ceiling >= 1 ? ceiling : null;
}

const reserveFailures: [string, string][] = [
  ["Three attachments maximum", "three_attachments_maximum"],
  [
    "Uploads temporarily full. Investment processing continues",
    "uploads_temporarily_full",
  ],
  [
    "Previous uploads awaiting cleanup. Please try again later",
    "uploads_awaiting_cleanup",
  ],
  ["Reservation unavailable", "reservation_unavailable"],
];

/**
 * Reserves a place for one file on the caller's own reservation. The file
 * must then be stored at the returned `path` and finalized within 15 minutes.
 */
export async function reserveDepositSlip(
  ctx: InvestorCtx,
  input:
    | ReserveDepositSlipInput
    | { investmentId: string; mime: string; bytes: number },
  scope: ReservationScope = OWN,
): Promise<CommandResult<{ slip: DepositSlip }>> {
  const db = ctx.db as unknown as SlipDb;
  if (!(await reservationOpen(db, ctx, input.investmentId, scope)))
    return UNAVAILABLE;
  if (process.env.DEPOSIT_SLIPS_ENABLED !== "true")
    return fail(
      "uploads_unavailable",
      "Uploads are temporarily unavailable. Investment processing continues.",
    );
  // A tool's arguments were already checked against the same rules; a value
  // from the browser that breaks them is thrown, as the action always did.
  z.enum(SLIP_TYPES as [string, ...string[]]).parse(input.mime);
  z.number().int().min(1).max(2097152).parse(input.bytes);
  const ceiling = ceilingBytes();
  if (ceiling === null)
    return fail("uploads_unavailable", "Uploads temporarily unavailable.");
  const { data, error } = await db.rpc("reserve_deposit_slip", {
    p_investor: ctx.userId,
    p_investment: input.investmentId,
    p_mime: input.mime,
    p_bytes: input.bytes,
    p_ceiling: ceiling,
  });
  if (error) {
    const known = reserveFailures.find(([message]) =>
      error.message.includes(message),
    );
    return known
      ? fail(known[1], known[0])
      : fail(
          "uploads_unavailable",
          "Uploads are temporarily unavailable. Investment processing continues.",
        );
  }
  return ok("Upload reserved.", { slip: data as DepositSlip });
}

const NOT_SAVED = fail(
  "deposit_slip_not_saved",
  "Could not save this file. Use a valid photo or unencrypted PDF up to 2 MiB, and check the reservation is still pending.",
);

const NOT_CHECKED = fail(
  "deposit_slip_not_checked",
  "Could not check this file just now. Please try again.",
  { retryable: true },
);

/**
 * The gate for every upload: reads the stored file back, checks its size and
 * that it really is the photo or PDF it claims to be, and only then marks the
 * slip ready. A file that fails the check, or whose reservation has closed, is
 * discarded. When storage or the database cannot answer, the slip is left as
 * it is: another attempt may succeed or may already have attached it, and the
 * scheduled cleanup removes slips nobody finishes.
 */
export async function finalizeDepositSlip(
  ctx: InvestorCtx,
  input: { investmentId: string; slipId: string },
  scope: ReservationScope = OWN,
): Promise<CommandResult<{ slipId: string }>> {
  const db = ctx.db as unknown as SlipDb;
  const reservation = await reservationState(
    db,
    ctx,
    input.investmentId,
    scope,
  );
  if (reservation === "unknown") return NOT_CHECKED;
  if (reservation === "closed") return UNAVAILABLE;
  const { data: d, error: lookupError } = await db
    .from("deposit_slips")
    .select(SLIP_COLUMNS)
    .eq("id", input.slipId)
    .eq("investment_id", input.investmentId)
    .eq("investor_id", ctx.userId)
    .single();
  if (readFailed(lookupError)) return NOT_CHECKED;
  const attached = ok("Deposit slip attached.", { slipId: input.slipId });
  if (d?.state === "ready" && Date.parse(d.expires_at) > Date.now())
    return attached;
  if (d?.state !== "uploading")
    return fail("upload_unavailable", "Upload unavailable.");
  const discard = async () => {
    await db
      .from("deposit_slips")
      .update({ state: "deleting" })
      .eq("id", input.slipId)
      .eq("investment_id", input.investmentId)
      .eq("investor_id", ctx.userId)
      .eq("state", "uploading");
    return NOT_SAVED;
  };
  let bytes: Uint8Array;
  try {
    const { data: file, error } = await db.storage
      .from("deposit-slips")
      .download(d.path);
    if (error || !file) return NOT_CHECKED;
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return NOT_CHECKED;
  }
  if (bytes.length !== d.bytes) return discard();
  try {
    await validateDepositSlip(bytes, d.mime);
  } catch {
    return discard();
  }
  try {
    const { data: finished, error } = await db.rpc("finalize_deposit_slip", {
      p_id: input.slipId,
      p_investor: ctx.userId,
    });
    if (error) return NOT_CHECKED;
    if (!finished) return discard();
  } catch {
    return NOT_CHECKED;
  }
  return attached;
}

/**
 * Removes one of the caller's own deposit slips (also a reserved place that
 * was never used). A slip that does not match is left alone and reported as
 * removed, as the page does.
 */
export async function removeDepositSlip(
  ctx: InvestorCtx,
  input: { investmentId: string; slipId: string },
  scope: ReservationScope = OWN,
): Promise<CommandResult<{ slipId: string }>> {
  const db = ctx.db as unknown as SlipDb;
  if (!(await reservationOpen(db, ctx, input.investmentId, scope)))
    return UNAVAILABLE;
  const { error } = await db
    .from("deposit_slips")
    .update({ state: "deleting" })
    .eq("id", input.slipId)
    .eq("investment_id", input.investmentId)
    .eq("investor_id", ctx.userId);
  if (error)
    return fail("attachment_not_removed", "Could not remove attachment.", {
      retryable: true,
    });
  return ok("Attachment removed.", { slipId: input.slipId });
}

/** A short-lived link to one ready deposit slip of a reservation. */
export async function viewDepositSlip(
  ctx: InvestorCtx,
  input: { investmentId: string; slipId: string },
  options: { seconds?: number; scope?: ReservationScope } = {},
): Promise<CommandResult<{ url: string; mime: string | null }>> {
  const scope = options.scope ?? OWN;
  const db = ctx.db as unknown as SlipDb;
  if (!(await reservationOpen(db, ctx, input.investmentId, scope)))
    return UNAVAILABLE;
  let query = db
    .from("deposit_slips")
    .select("path,mime")
    .eq("id", input.slipId)
    .eq("investment_id", input.investmentId);
  if (scope !== ANY) query = query.eq("investor_id", ctx.userId);
  const { data: file } = await query
    .eq("state", "ready")
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (!file) return fail("attachment_unavailable", "Attachment unavailable.");
  const { data, error } = await db.storage
    .from("deposit-slips")
    .createSignedUrl(file.path, options.seconds ?? 60);
  if (error || !data)
    return fail("attachment_not_opened", "Could not open attachment.", {
      retryable: true,
    });
  return ok("Deposit slip link.", {
    url: data.signedUrl as string,
    mime: typeof file.mime === "string" ? file.mime : null,
  });
}

/**
 * For a caller that cannot send a file straight to storage: a one-time URL
 * the file can be sent to with an HTTP PUT. It replaces the browser's own
 * signed-in upload. Nothing is attached until `finalizeDepositSlip` accepts
 * the stored file.
 */
export async function reserveDepositSlipUpload(
  ctx: InvestorCtx,
  input: ReserveDepositSlipInput,
): Promise<
  CommandResult<{
    slipId: string;
    uploadUrl: string;
    mime: string;
    bytes: number;
  }>
> {
  const reserved = await reserveDepositSlip(ctx, input);
  if (!reserved.ok) return reserved;
  const { slip } = reserved.data;
  const db = ctx.db as unknown as SlipDb;
  // No upsert: the URL can store the file once and cannot replace it.
  const { data, error } = await db.storage
    .from("deposit-slips")
    .createSignedUploadUrl(slip.path, { upsert: false });
  if (error || !data?.signedUrl) {
    await db
      .from("deposit_slips")
      .update({ state: "deleting" })
      .eq("id", slip.id)
      .eq("investor_id", ctx.userId)
      .eq("state", "uploading");
    return fail(
      "uploads_unavailable",
      "Uploads are temporarily unavailable. Investment processing continues.",
      { retryable: true },
    );
  }
  return ok(
    "Upload reserved. Send the file to the upload URL, then finalize it within 15 minutes.",
    {
      slipId: slip.id,
      uploadUrl: data.signedUrl,
      mime: input.mime,
      bytes: input.bytes,
    },
  );
}

/**
 * Attaches a file sent inline: reserves a place, stores the bytes, and runs
 * the same finalize gate as every other upload. A file that fails the check
 * is discarded; one that could not be checked yet stays stored, and the answer
 * names the slip to finalize so that nobody uploads it twice.
 */
export async function uploadDepositSlip(
  ctx: InvestorCtx,
  input: UploadDepositSlipInput,
): Promise<CommandResult<{ slipId: string; mime: string; bytes: number }>> {
  const bytes = Buffer.from(input.contentBase64, "base64");
  if (!bytes.length || bytes.length > 2097152)
    return fail(
      "deposit_slip_too_large",
      "Use a photo or PDF up to 2 MiB.",
    );
  // Check the bytes before anything is reserved or stored.
  try {
    await validateDepositSlip(new Uint8Array(bytes), input.mime);
  } catch {
    return NOT_SAVED;
  }
  const reserved = await reserveDepositSlip(ctx, {
    investmentId: input.investmentId,
    mime: input.mime,
    bytes: bytes.length,
  });
  if (!reserved.ok) return reserved;
  const { slip } = reserved.data;
  const db = ctx.db as unknown as SlipDb;
  const { error } = await db.storage
    .from("deposit-slips")
    .upload(slip.path, bytes, { contentType: input.mime, upsert: false });
  if (error) {
    await db
      .from("deposit_slips")
      .update({ state: "deleting" })
      .eq("id", slip.id)
      .eq("investor_id", ctx.userId);
    return NOT_SAVED;
  }
  const finalized = await finalizeDepositSlip(ctx, {
    investmentId: input.investmentId,
    slipId: slip.id,
  });
  if (!finalized.ok)
    return finalized.retryable
      ? fail(
          finalized.code,
          `The file is stored but could not be checked just now. Do not upload it again: finalize slip ${slip.id} within 15 minutes.`,
        )
      : finalized;
  return ok("Deposit slip attached.", {
    slipId: slip.id,
    mime: input.mime,
    bytes: bytes.length,
  });
}
