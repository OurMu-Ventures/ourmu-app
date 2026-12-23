import "server-only";

import { randomInt, randomUUID } from "node:crypto";

import { sendTransactionalEmail } from "@/lib/email/send";
import { EmailQuotaError, EmailRateLimitError } from "@/lib/email/quota";
import { getPublicEnv } from "@/lib/env";
import {
  MCP_CONFIRMATION_CODE_DIGITS,
  MCP_CONFIRMATION_TTL_SECONDS,
} from "@/lib/mcp/limits";
import {
  consumeConfirmation,
  createConfirmation,
  discardConfirmation,
  releaseConfirmation,
} from "@/lib/mcp/store";
import type {
  ConfirmationInput,
  ConfirmationPreview,
  McpActor,
  McpErrorCode,
  ToolConfirmationRequiredResult,
  ToolErrorResult,
} from "@/lib/mcp/types";
import { fingerprintAgentValue } from "@/lib/security/crypto";

// The per-action code for critical tools (design 9.2). Two calls:
//
//   1. The agent calls the tool with its real arguments. `requestConfirmation`
//      stores a pending confirmation bound to those arguments and emails an
//      8-digit code to the account's primary address with the summary.
//   2. The person gives the agent the code; the agent repeats the same call
//      with `confirmation: { id, code }`. `claimConfirmation` consumes it
//      atomically in the database, and only then does the command run.
//
// The code never reaches the database, the call log, the audit trail or a
// log line: only a keyed fingerprint bound to the confirmation id is stored,
// and the database compares fingerprints. Limits (five attempts per
// confirmation, wrong codes per hour and per day, code emails per day) are
// enforced inside the database functions.

/**
 * JSON with object keys sorted at every level and `undefined` members left
 * out, so the same arguments always give the same text whatever order the
 * agent sent them in.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value)) ?? "null";
}

function canonical(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return typeof value === "bigint" ? value.toString() : value;
  }
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : canonical(item)));
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const member = (value as Record<string, unknown>)[key];
    if (member !== undefined) sorted[key] = canonical(member);
  }
  return sorted;
}

/**
 * The keyed hash of one tool call's arguments (already without
 * `confirmation` and `idempotency_key`), bound to the tool and the user.
 * With `revision`, also bound to the state the summary was built from, so a
 * change between the two calls needs a new code.
 */
export function toolInputHash(input: {
  tool: string;
  userId: string;
  args: unknown;
  revision?: string;
}) {
  return fingerprintAgentValue(
    "agent-input",
    canonicalJson({
      tool: input.tool,
      user: input.userId,
      args: input.args,
      ...(input.revision === undefined ? {} : { revision: input.revision }),
    }),
  );
}

function codeHash(confirmationId: string, code: string) {
  return fingerprintAgentValue("agent-code", `${confirmationId}:${code}`);
}

function newCode() {
  return String(randomInt(0, 10 ** MCP_CONFIRMATION_CODE_DIGITS)).padStart(
    MCP_CONFIRMATION_CODE_DIGITS,
    "0",
  );
}

type StepUpCall = {
  actor: McpActor;
  tool: string;
  /** The parsed arguments without `confirmation` and `idempotency_key`. */
  args: unknown;
  preview: ConfirmationPreview;
  /** The tool call's request id. */
  requestId: string;
  signal?: AbortSignal;
};

function error(
  code: McpErrorCode,
  message: string,
  retryAfterSeconds?: number | null,
): ToolErrorResult {
  return {
    status: "error",
    code,
    message,
    ...(retryAfterSeconds ? { retry_after_seconds: retryAfterSeconds } : {}),
  };
}

function waitText(seconds: number | null | undefined) {
  if (!seconds) return "later";
  if (seconds < 90) return "in about a minute";
  if (seconds < 5400) return `in about ${Math.round(seconds / 60)} minutes`;
  return `in about ${Math.round(seconds / 3600)} hours`;
}

/** Where the email sends someone who did not ask for the change. */
function manageUrl(actor: McpActor) {
  const path = actor.role === "admin" ? "/admin/settings" : "/profile";
  return new URL(path, getPublicEnv().NEXT_PUBLIC_APP_URL).toString();
}

/** True when the provider certainly did not accept the message. */
function providerRefused(cause: unknown) {
  if (cause instanceof EmailQuotaError || cause instanceof EmailRateLimitError) {
    return true;
  }
  return (
    cause instanceof Error &&
    (cause.message.startsWith("EMAIL_DELIVERY_FAILED") ||
      cause.message === "EMAIL_PROVIDER_NOT_CONFIGURED")
  );
}

/**
 * First call of a critical tool: store the pending confirmation and email the
 * code. The same pending request (same arguments, same state) is reused
 * without another email; different arguments replace the earlier request.
 */
export async function requestConfirmation(
  call: StepUpCall,
): Promise<ToolConfirmationRequiredResult | ToolErrorResult> {
  const { actor, tool, signal } = call;
  const confirmationId = randomUUID();
  const code = newCode();
  const created = await createConfirmation(
    {
      confirmationId,
      userId: actor.userId,
      clientId: actor.clientId,
      tool,
      inputHash: toolInputHash({
        tool,
        userId: actor.userId,
        args: call.args,
        revision: call.preview.revision,
      }),
      summary: call.preview.summary,
      codeHash: codeHash(confirmationId, code),
      requestId: call.requestId,
    },
    signal,
  );
  if (created.status === "refused") {
    if (created.code === "confirmation_locked") {
      return error(
        "confirmation_locked",
        `Too many wrong codes were entered for this account. Protected changes are locked; try again ${waitText(created.retryAfterSeconds)}. Tell the account holder.`,
        created.retryAfterSeconds,
      );
    }
    if (created.code === "agent_access_off" || created.code === "grant_missing") {
      return error(
        created.code,
        created.code === "agent_access_off"
          ? "Agent access is switched off."
          : "This agent's access was removed. Connect again from the AI client.",
      );
    }
    return error(
      "confirmation_unavailable",
      `No more confirmation codes can be emailed right now. Try again ${waitText(created.retryAfterSeconds)}, or make this change in the portal.`,
      created.retryAfterSeconds,
    );
  }
  if (created.status === "created") {
    try {
      await sendTransactionalEmail({
        to: actor.profile.email,
        template: "agent_confirmation_code",
        agentConfirmation: {
          code,
          summary: call.preview.summary,
          clientName: actor.clientName,
          expiresInMinutes: Math.round(MCP_CONFIRMATION_TTL_SECONDS / 60),
          manageUrl: manageUrl(actor),
        },
        idempotencyKey: `agent-confirmation/${confirmationId}`,
        signal,
      });
    } catch (cause) {
      // The code cannot reach the person, so the pending request is useless.
      // The email budget is handed back only when the provider certainly
      // refused the message; after a timeout it may still have been sent.
      await discardConfirmation({
        confirmationId,
        userId: actor.userId,
        refundEmail: providerRefused(cause),
      }).catch(() => false);
      return error(
        "confirmation_unavailable",
        "The confirmation code could not be emailed. Nothing was changed. Try again in a few minutes, or make this change in the portal.",
        cause instanceof EmailRateLimitError ? 60 : null,
      );
    }
  }
  const reused = created.status === "reused";
  return {
    status: "confirmation_required",
    confirmation_id: created.confirmationId,
    method: created.method,
    summary: call.preview.summary,
    expires_at: created.expiresAt,
    message: reused
      ? "Nothing has changed yet. A code for this exact change was already emailed to the account holder and is still valid; no new email was sent. Ask them for it, then call this tool again with the same arguments plus confirmation: { id, code }."
      : "Nothing has changed yet. A one-time code was emailed to the account holder's primary address. Show them the summary, ask for the code, then call this tool again with the same arguments plus confirmation: { id, code }.",
  };
}

export type ConfirmationClaim =
  | { ok: true; confirmationId: string }
  | { ok: false; result: ToolErrorResult };

/**
 * Second call of a critical tool: consume the confirmation. Only `ok: true`
 * lets the command run. Every claim, right or wrong, uses one attempt.
 */
export async function claimConfirmation(
  call: StepUpCall & { confirmation: ConfirmationInput },
): Promise<ConfirmationClaim> {
  const { actor, tool, confirmation } = call;
  const claimed = await consumeConfirmation(
    {
      confirmationId: confirmation.id,
      userId: actor.userId,
      clientId: actor.clientId,
      tool,
      inputHash: toolInputHash({
        tool,
        userId: actor.userId,
        args: call.args,
        revision: call.preview.revision,
      }),
      codeHash: codeHash(confirmation.id, confirmation.code),
      requestId: call.requestId,
    },
    call.signal,
  );
  if (claimed.status === "consumed") {
    return { ok: true, confirmationId: confirmation.id };
  }
  const again =
    "Call the tool again without confirmation to get a new code.";
  switch (claimed.status) {
    case "wrong_code":
      return {
        ok: false,
        result: error(
          "confirmation_invalid",
          claimed.attemptsLeft
            ? `That code is not correct. Nothing was changed. ${claimed.attemptsLeft} attempt${claimed.attemptsLeft === 1 ? "" : "s"} left for this code. Ask the account holder to read it again; do not guess.`
            : `That code is not correct and this confirmation can no longer be used. Nothing was changed. ${again}`,
        ),
      };
    case "locked":
      return {
        ok: false,
        result: error(
          "confirmation_locked",
          `Too many wrong codes were entered for this account. Nothing was changed. Protected changes are locked; try again ${waitText(claimed.retryAfterSeconds)}. Tell the account holder.`,
          claimed.retryAfterSeconds,
        ),
      };
    case "input_changed":
      return {
        ok: false,
        result: error(
          "confirmation_input_changed",
          `The arguments, or the record they apply to, changed after the code was issued. Nothing was changed. ${again}`,
        ),
      };
    case "expired":
      return {
        ok: false,
        result: error(
          "confirmation_expired",
          `That code has expired. Nothing was changed. ${again}`,
        ),
      };
    default:
      // exhausted, used, superseded, not_found
      return {
        ok: false,
        result: error(
          "confirmation_invalid",
          `That confirmation can no longer be used. Nothing was changed. ${again}`,
        ),
      };
  }
}

/**
 * After a command failed in a way that changed nothing (`retryable`): make
 * the consumed confirmation valid again until it expires, so the person does
 * not need a second code. A final failure, like success, leaves it used.
 */
export async function releaseClaim(input: {
  confirmationId: string;
  userId: string;
  requestId: string;
}) {
  return releaseConfirmation(input).catch(() => false);
}
