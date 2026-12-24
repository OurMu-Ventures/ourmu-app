import "server-only";

import { randomUUID } from "node:crypto";

import { z } from "zod";

import { requestIdSequence } from "@/lib/commands/context";
import {
  EFFECT_SIGN_OUT_EVERYWHERE,
  withoutWebOnly,
  type CommandResult,
} from "@/lib/commands/result";
import type { Json } from "@/lib/database.types";
import {
  MCP_CONFIRMATION_SUMMARY_MAX_CHARS,
  MCP_LINKED_REQUEST_IDS_MAX,
  MCP_RESULT_MAX_CHARS,
  MCP_RESULT_REF_MAX_BYTES,
} from "@/lib/mcp/limits";
import type { McpSession } from "@/lib/mcp/session";
import {
  claimConfirmation,
  releaseClaim,
  requestConfirmation,
  toolInputHash,
} from "@/lib/mcp/step-up";
import {
  beginToolCall,
  finishToolCall,
  McpStoreError,
  revokeGrants,
} from "@/lib/mcp/store";
import { withEatTimes } from "@/lib/mcp/times";
import {
  CONFIRMATION_FIELD,
  confirmationInputSchema,
  IDEMPOTENCY_KEY_FIELD,
  idempotencyKeySchema,
  toolAnnotations,
  type ConfirmationInput,
  type ConfirmationPreview,
  type McpErrorCode,
  type ToolCall,
  type ToolCallRefusalCode,
  type ToolCtx,
  type ToolErrorResult,
  type ToolLink,
  type ToolMeta,
  type ToolOkResult,
  type ToolResult,
} from "@/lib/mcp/types";

export * from "@/lib/mcp/pagination";

// Everything that happens around a tool's handler, in one place, so a tool is
// only its metadata plus a call to a command or query:
//
//   check the role, the two-factor approval and the arguments
//   mcp_begin_tool_call: limits, idempotent replay, repeated-failure refusal, email budget
//     (a call refused by the first step is still counted and logged here, so
//     a loop of bad calls runs into the same limits as any other)
//   one request id per call (the first id the context hands out)
//   critical tools: preview, emailed code, atomic consumption
//   the handler
//   strip GUI-only values, apply effects, cap the size
//   mcp_finish_tool_call
//
// Nothing here logs arguments, codes or results.

/** The part of a tool that does the work. */
type ToolImplementation<M extends ToolMeta, Output> = {
  /** Calls one command or query. Authorization already happened: `ctx` is the proof. */
  handler(
    ctx: ToolCtx<M["role"]>,
    input: z.output<M["inputSchema"]>,
    call: ToolCall,
  ): Promise<CommandResult<Output>>;
  /**
   * Critical tools only: whether this call needs a code. Absent means every
   * call does.
   */
  isCritical?(input: z.output<M["inputSchema"]>): boolean;
  /**
   * Critical tools only (required for them): do the pre-reads the page shows
   * and describe the change. `revision` names the state the summary was built
   * from; if it differs on the second call the code is refused.
   */
  preview?(
    ctx: ToolCtx<M["role"]>,
    input: z.output<M["inputSchema"]>,
  ): Promise<CommandResult<ConfirmationPreview>>;
  /**
   * Files or pages the agent may fetch, built from a successful result. Sent
   * as resource links and never stored.
   */
  links?(data: Output): ToolLink[];
  /**
   * The result holds something that must not be kept (a signed URL, a
   * token). Its data is then left out of the call log, and a replay under
   * the same idempotency key reports success without the details.
   */
  sensitiveResult?: boolean;
};

/** A tool ready to register: metadata plus its implementation, input types erased. */
export type Tool = {
  meta: ToolMeta;
  handler(
    ctx: ToolCtx,
    input: Record<string, unknown>,
    call: ToolCall,
  ): Promise<CommandResult<unknown>>;
  isCritical?(input: Record<string, unknown>): boolean;
  preview?(
    ctx: ToolCtx,
    input: Record<string, unknown>,
  ): Promise<CommandResult<ConfirmationPreview>>;
  links?(data: unknown): ToolLink[];
  sensitiveResult?: boolean;
};

/**
 * Attaches a handler to a tool's metadata. The metadata comes from a
 * pure-data module (src/lib/mcp/tools/<area>.meta.ts) and was already checked
 * by `defineToolMeta`.
 */
export function defineTool<M extends ToolMeta, Output>(
  meta: M,
  implementation: ToolImplementation<M, Output>,
): Tool {
  if (meta.critical && !implementation.preview) {
    throw new Error(`Tool ${meta.name}: a critical tool needs a preview.`);
  }
  if (!meta.critical && (implementation.preview || implementation.isCritical)) {
    throw new Error(
      `Tool ${meta.name}: only a critical tool takes preview or isCritical.`,
    );
  }
  return { meta, ...implementation } as unknown as Tool;
}

// ---------------------------------------------------------------------------
// What the agent sees
// ---------------------------------------------------------------------------

/** The arguments a tool is listed with: its own, plus the two the wrapper adds. */
export function toolInputSchema(meta: ToolMeta): z.ZodObject {
  return meta.inputSchema.extend({
    ...(meta.kind === "write"
      ? {
          [IDEMPOTENCY_KEY_FIELD]: idempotencyKeySchema
            .optional()
            .describe(
              "Optional. A repeat with the same key and arguments returns the first outcome instead of acting twice.",
            ),
        }
      : {}),
    ...(meta.critical
      ? {
          [CONFIRMATION_FIELD]: confirmationInputSchema
            .optional()
            .describe(
              "Second call only: the confirmation_id from the first answer and the code emailed to the account holder.",
            ),
        }
      : {}),
  });
}

const CRITICAL_NOTE =
  " Needs a one-time code emailed to the account holder: the first call returns confirmation_required and changes nothing.";

/** What a tool is registered with on the MCP server. */
export function toolRegistration(meta: ToolMeta) {
  return {
    title: meta.title,
    description: meta.critical
      ? `${meta.description}${CRITICAL_NOTE}`
      : meta.description,
    inputSchema: toolInputSchema(meta),
    annotations: toolAnnotations(meta),
  };
}

/**
 * The MCP result for a tool answer: the JSON as text, the same as structured
 * content, and any links. Every answer passes here, so this is where times
 * become East Africa Time, as the server's instructions promise. Handlers,
 * revisions and the call log keep times as stored.
 */
export function toCallToolResult(answer: ToolResult) {
  const result = withEatTimes(answer);
  const links = result.status === "ok" ? (result.links ?? []) : [];
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(result) },
      ...links.map((link) => ({
        type: "resource_link" as const,
        uri: link.uri,
        name: link.name,
        ...(link.mimeType ? { mimeType: link.mimeType } : {}),
      })),
    ],
    structuredContent: result as unknown as Record<string, unknown>,
    ...(result.status === "error" ? { isError: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

function toolError(
  code: McpErrorCode | string,
  message: string,
  extras: Partial<Omit<ToolErrorResult, "status" | "code" | "message">> = {},
): ToolErrorResult {
  return { status: "error", code, message, ...extras };
}

function waitText(seconds: number | null) {
  if (!seconds) return "later";
  if (seconds < 90) return "in about a minute";
  if (seconds < 5400) return `in about ${Math.round(seconds / 60)} minutes`;
  return `in about ${Math.round(seconds / 3600)} hours`;
}

function refusal(
  code: ToolCallRefusalCode,
  retryAfterSeconds: number | null,
): ToolErrorResult {
  const retry = retryAfterSeconds
    ? { retry_after_seconds: retryAfterSeconds }
    : {};
  const when = waitText(retryAfterSeconds);
  switch (code) {
    case "agent_access_off":
      return toolError(code, "Agent access is switched off. Nothing was changed.");
    case "grant_missing":
      return toolError(
        code,
        "This agent's access was removed or the account is not active. Connect again from the AI client.",
      );
    case "rate_limited_calls":
      return toolError(
        "rate_limited",
        `Too many calls in the last hour. Stop and try again ${when}.`,
        retry,
      );
    case "rate_limited_writes":
      return toolError(
        "rate_limited",
        `Too many changes in the last hour. Nothing was changed. Stop and try again ${when}.`,
        retry,
      );
    case "idempotency_conflict":
      return toolError(
        code,
        "This idempotency_key was already used with different arguments. Nothing was changed. Use a new key for a different request.",
      );
    case "idempotency_in_progress":
      return toolError(
        code,
        `The first call with this idempotency_key is still running. Wait and repeat it ${when}.`,
        retry,
      );
    case "idempotency_unknown":
      return toolError(
        code,
        "An earlier call with this idempotency_key did not report how it ended, so it will not be run again. Read the record to see whether the change happened before trying with a new key.",
      );
    case "repeated_failure":
      return toolError(
        code,
        `The same call has failed several times in a row. Stop, tell the person what failed, and ask them how to proceed. It can be tried again ${when}.`,
        retry,
      );
    default:
      return toolError(
        "email_budget_exhausted",
        `The email allowance for agent actions is used up. Nothing was changed. Try again ${when}, or do this in the portal.`,
        retry,
      );
  }
}

function invalidInput(fieldErrors: Record<string, string[]>): ToolErrorResult {
  const fields = Object.keys(fieldErrors);
  return toolError(
    "invalid_input",
    fields.length
      ? `Check these arguments and try again: ${fields.join(", ")}.`
      : "The arguments are not valid for this tool.",
    fields.length ? { field_errors: fieldErrors } : {},
  );
}

function fieldErrorsOf(error: z.ZodError, prefix = "") {
  const out: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const path = [prefix, ...issue.path.map(String)].filter(Boolean).join(".");
    (out[path || "arguments"] ??= []).push(issue.message);
  }
  return out;
}

// ---------------------------------------------------------------------------
// One tool call
// ---------------------------------------------------------------------------

type StoredResult = {
  status: "ok" | "error";
  message: string;
  code?: string;
  data?: unknown;
  data_omitted?: true;
  effects?: string[];
  field_errors?: Record<string, string[]>;
  reference?: string;
};

/** The answer to keep for an idempotent replay. Never links; never sensitive data. */
function storedResult(result: ToolResult, tool: Tool): Json | null {
  if (result.status === "confirmation_required") return null;
  let stored: StoredResult;
  if (result.status === "error") {
    stored = {
      status: "error",
      code: result.code,
      message: result.message,
      ...(result.field_errors ? { field_errors: result.field_errors } : {}),
      ...(result.reference ? { reference: result.reference } : {}),
    };
  } else {
    stored = {
      status: "ok",
      message: result.message,
      ...(tool.sensitiveResult
        ? { data_omitted: true as const }
        : { data: result.data ?? null }),
      ...(result.effects ? { effects: result.effects } : {}),
    };
    if (
      !tool.sensitiveResult &&
      Buffer.byteLength(JSON.stringify(stored)) > MCP_RESULT_REF_MAX_BYTES
    ) {
      stored = {
        status: "ok",
        message: result.message,
        data_omitted: true,
        ...(result.effects ? { effects: result.effects } : {}),
      };
    }
  }
  return stored as unknown as Json;
}

const REPLAY_WITHOUT_DATA =
  " This is the outcome of the first call with this idempotency_key; its details were not kept. Read the record to see the result.";

function replayed(
  original: { outcome: "ok" | "error"; errorCode: string | null; resultRef: unknown },
): ToolResult {
  const stored = (original.resultRef ?? {}) as Partial<StoredResult>;
  if (original.outcome === "error") {
    return {
      status: "error",
      code: stored.code ?? original.errorCode ?? "internal_error",
      message:
        stored.message ??
        "The first call with this idempotency_key failed. It was not run again.",
      ...(stored.field_errors ? { field_errors: stored.field_errors } : {}),
      ...(stored.reference ? { reference: stored.reference } : {}),
      replayed: true,
    };
  }
  const kept = stored.status === "ok" && !stored.data_omitted && "data" in stored;
  return {
    status: "ok",
    message: kept
      ? (stored.message ?? "Done.")
      : `${stored.message ?? "The first call with this idempotency_key succeeded."}${REPLAY_WITHOUT_DATA}`,
    data: kept ? stored.data : null,
    ...(stored.effects ? { effects: stored.effects } : {}),
    replayed: true,
  };
}

const EFFECT_AGENT_ACCESS_ENDED = "agent_access_ended";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function logFailure(event: string, detail: Record<string, unknown>) {
  // Stable fields only: never arguments, codes, results or error messages.
  console.error(event, detail);
}

function errorName(cause: unknown) {
  if (cause instanceof McpStoreError) return `McpStoreError:${cause.rpc}`;
  return cause instanceof Error ? cause.name : "unknown";
}

/**
 * Runs one tool call for a verified caller and returns the answer the agent
 * receives. Never throws: every failure becomes an error result with a code.
 */
export async function runTool(
  tool: Tool,
  session: McpSession,
  rawArguments: unknown,
): Promise<ToolResult> {
  const { meta } = tool;
  const { actor } = session;
  const signal = session.signal;
  // The request's signal stops reads and the wrapper's own bookkeeping when
  // the agent goes away. A command that changes data never gets it: stopped
  // between two of its writes it would leave the change half made.
  const readSignal = meta.kind === "read" ? signal : undefined;

  // 1. Role, two-factor and arguments. `confirmation` and `idempotency_key`
  //    belong to the wrapper and are taken out before anything is hashed,
  //    stored or handed on. A call refused here is still begun and finished
  //    below, so it counts toward the limits and shows in the call log.
  const args: Record<string, unknown> =
    rawArguments && typeof rawArguments === "object" && !Array.isArray(rawArguments)
      ? { ...(rawArguments as Record<string, unknown>) }
      : {};
  const rawKey = args[IDEMPOTENCY_KEY_FIELD];
  const rawConfirmation = args[CONFIRMATION_FIELD];
  delete args[IDEMPOTENCY_KEY_FIELD];
  delete args[CONFIRMATION_FIELD];

  const parsed = meta.inputSchema.safeParse(args);
  const fieldErrors = parsed.success ? {} : fieldErrorsOf(parsed.error);
  let idempotencyKey: string | null = null;
  if (meta.kind === "write" && rawKey != null) {
    const key = idempotencyKeySchema.safeParse(rawKey);
    if (key.success) idempotencyKey = key.data;
    else {
      fieldErrors[IDEMPOTENCY_KEY_FIELD] = [
        "Use 8 to 200 letters, digits, dots, colons, hyphens or underscores.",
      ];
    }
  }
  let confirmation: ConfirmationInput | null = null;
  if (meta.critical && rawConfirmation != null) {
    const given = confirmationInputSchema.safeParse(rawConfirmation);
    if (given.success) confirmation = given.data;
    else {
      fieldErrors[CONFIRMATION_FIELD] = [
        "Give the confirmation_id from the first answer as id and the 8-digit emailed code as code.",
      ];
    }
  }
  let refusedEarly: ToolErrorResult | null = null;
  if (meta.role === "admin" && actor.role !== "admin") {
    refusedEarly = toolError("forbidden", "This tool is for administrators.");
  } else if (meta.role === "admin" && !actor.mfa) {
    refusedEarly = toolError(
      "mfa_stale",
      "Administrator tools need agent access that was approved with two-factor authentication recently. Ask the administrator to connect this agent again from the AI client and approve it with their authenticator code.",
    );
  } else if (!parsed.success || Object.keys(fieldErrors).length) {
    refusedEarly = invalidInput(fieldErrors);
  }
  // Without valid arguments there is nothing to run; the raw ones are only
  // hashed, so the same bad call repeated is recognised as the same failure.
  const input = (
    !refusedEarly && parsed.success ? parsed.data : {}
  ) as Record<string, unknown>;

  const critical =
    !refusedEarly && meta.critical && (tool.isCritical?.(input) ?? true);
  const asksForCode = critical && !confirmation;
  // Neither an early refusal nor a request for a code may be replayed in
  // place of the real action, and neither sends email.
  const actsNow = !refusedEarly && !asksForCode;
  const requestId = randomUUID();
  const ids = requestIdSequence(requestId);
  const adoptedRequestIds: string[] = [];
  const call: ToolCall = {
    requestId,
    tool: meta.name,
    confirmed: false,
    linkRequestId(id) {
      if (
        typeof id === "string" &&
        UUID.test(id) &&
        id !== requestId &&
        !adoptedRequestIds.includes(id)
      ) {
        adoptedRequestIds.push(id);
      }
    },
  };

  // 2. Limits, idempotency and the call log. The first call of a critical
  //    tool only asks for a code: it takes no idempotency key and reserves no
  //    emails, so it can never be replayed in place of the real action.
  let callId: string;
  try {
    const begun = await beginToolCall(
      {
        requestId,
        userId: actor.userId,
        clientId: actor.clientId,
        sessionId: actor.sessionId,
        tool: meta.name,
        kind: meta.kind,
        inputHash:
          meta.kind === "write"
            ? toolInputHash({
                tool: meta.name,
                userId: actor.userId,
                args: refusedEarly ? args : input,
              })
            : null,
        idempotencyKey: actsNow ? idempotencyKey : null,
        directEmails: actsNow ? meta.emailCount : 0,
      },
      signal,
    );
    if (begun.status === "refused") {
      return refusal(begun.code, begun.retryAfterSeconds);
    }
    if (begun.status === "replay") return replayed(begun.original);
    callId = begun.callId;
  } catch (cause) {
    logFailure("mcp.tool.begin_failed", {
      tool: meta.name,
      requestId,
      error: errorName(cause),
    });
    // The call was going to be refused anyway: say why.
    if (refusedEarly) return refusedEarly;
    return toolError(
      "internal_error",
      "The call could not be started. Nothing was changed. Try again shortly.",
      { reference: requestId },
    );
  }

  let claimedConfirmationId: string | null = null;
  const finish = async (
    result: ToolResult,
    options: { retryable?: boolean; rejected?: boolean; ran?: boolean } = {},
  ) => {
    const outcome =
      result.status === "confirmation_required"
        ? ("confirmation_required" as const)
        : options.rejected
          ? ("confirmation_rejected" as const)
          : result.status;
    try {
      await finishToolCall({
        callId,
        userId: actor.userId,
        outcome,
        errorCode: result.status === "error" ? result.code : null,
        retryable: options.retryable === true,
        resultRef: storedResult(result, tool),
        // Emails were reserved for the action. If it never ran, or failed
        // without changing anything, hand them back.
        emailsSent:
          meta.emailCount > 0 && actsNow && (!options.ran || options.retryable)
            ? 0
            : null,
        linkedRequestIds: [
          ...new Set([...adoptedRequestIds, ...ids.linked()]),
        ].slice(0, MCP_LINKED_REQUEST_IDS_MAX),
      });
    } catch (cause) {
      logFailure("mcp.tool.finish_failed", {
        tool: meta.name,
        requestId,
        outcome,
        error: errorName(cause),
      });
    }
    if (claimedConfirmationId && options.retryable) {
      await releaseClaim({
        confirmationId: claimedConfirmationId,
        userId: actor.userId,
        requestId,
      });
    }
    return result;
  };

  // Refused in step 1: recorded as a failed call, and nothing else happens.
  // (This must come before any context is built: `contextFor` throws for a
  // caller who may not have this tool's role.)
  if (refusedEarly) return finish(refusedEarly);

  // Whether the command itself was started. Before that point a failure has
  // certainly changed nothing.
  let entered = false;
  try {
    // 3. Critical tools: the per-action code.
    if (critical) {
      const previewCtx = session.contextFor(meta.role, {
        confirmationConsumed: false,
        newRequestId: ids.next,
        // The preview only reads.
        signal,
      });
      const preview = withoutWebOnly(await tool.preview!(previewCtx, input));
      if (!preview.ok) {
        return finish(
          toolError(preview.code, preview.message, {
            ...(preview.fieldErrors ? { field_errors: preview.fieldErrors } : {}),
            ...(preview.reference ? { reference: preview.reference } : {}),
          }),
          { retryable: preview.retryable },
        );
      }
      if (preview.data.summary.length > MCP_CONFIRMATION_SUMMARY_MAX_CHARS) {
        return finish(
          toolError(
            "confirmation_summary_too_long",
            `This change is too long to describe in a confirmation email (the description may be at most ${MCP_CONFIRMATION_SUMMARY_MAX_CHARS} characters). Nothing was changed. Shorten the text, or make this change in the portal.`,
          ),
        );
      }
      const stepUp = {
        actor,
        tool: meta.name,
        args: input,
        preview: preview.data,
        requestId,
        signal,
      };
      if (!confirmation) {
        const asked = await requestConfirmation(stepUp);
        // Not being able to send a code changes nothing, so it may be retried.
        return finish(asked, { retryable: asked.status === "error" });
      }
      const claim = await claimConfirmation({ ...stepUp, confirmation });
      if (!claim.ok) return finish(claim.result, { rejected: true });
      claimedConfirmationId = claim.confirmationId;
      call.confirmed = true;
      call.confirmedState = preview.data.expectedState;
    }

    // 4. The command or query.
    const ctx = session.contextFor(meta.role, {
      confirmationConsumed: call.confirmed,
      newRequestId: ids.next,
      ...(readSignal ? { signal: readSignal } : {}),
    });
    entered = true;
    const result = withoutWebOnly(await tool.handler(ctx, input, call));
    if (!result.ok) {
      return finish(
        toolError(result.code, result.message, {
          ...(result.fieldErrors ? { field_errors: result.fieldErrors } : {}),
          ...(result.reference ? { reference: result.reference } : {}),
        }),
        { retryable: result.retryable, ran: true },
      );
    }

    // 5. Effects the caller owes after success.
    const effects: string[] = [];
    for (const effect of result.effects ?? []) {
      if (effect !== EFFECT_SIGN_OUT_EVERYWHERE) {
        effects.push(effect);
        continue;
      }
      // The web signs the person out everywhere; here the same step ends
      // every agent's access to the account, this one included.
      await revokeGrants({
        actorId: actor.userId,
        adminAal2: false,
        userId: actor.userId,
        clientId: null,
        reason: "The account signed out everywhere.",
        requestId: ids.next(),
      });
      effects.push(EFFECT_AGENT_ACCESS_ENDED);
    }

    // 6. Shape and size.
    let answer: ToolOkResult = {
      status: "ok",
      message: result.message,
      data: result.data ?? null,
      ...(effects.length ? { effects } : {}),
    };
    if (JSON.stringify(answer).length > MCP_RESULT_MAX_CHARS) {
      if (meta.kind === "read") {
        return finish(
          toolError(
            "result_too_large",
            "The result is too large to return. Narrow the query: use a smaller limit, add filters, or ask for one record.",
          ),
          { ran: true },
        );
      }
      // The change happened; say so without the oversized details.
      answer = {
        ...answer,
        data: null,
        message: `${result.message} The details are too large to return here; read the record to see them.`,
      };
    }
    const links = tool.links?.(result.data) ?? [];
    await finish(answer, { ran: true });
    return links.length ? { ...answer, links } : answer;
  } catch (cause) {
    logFailure("mcp.tool.failed", {
      tool: meta.name,
      requestId,
      error: errorName(cause),
    });
    if (!entered) {
      // The preview, the code check or building the context failed: the
      // command never started. Recorded as retryable, so the same
      // idempotency key runs again instead of replaying this error, the
      // reserved emails are handed back and a claimed code stays valid.
      return finish(
        toolError(
          "internal_error",
          "The request could not be started. Nothing was changed. Try again shortly, or contact support with the reference.",
          { reference: requestId },
        ),
        { retryable: true },
      );
    }
    // The outcome is unknown, so it is recorded as final: the same
    // idempotency key replays this error instead of running again.
    return finish(
      toolError(
        "internal_error",
        meta.kind === "read"
          ? "The request could not be completed. Try again, or contact support with the reference."
          : "The request failed part-way and may or may not have been applied. Read the record to check before trying again, or contact support with the reference.",
        { reference: requestId },
      ),
      { ran: true },
    );
  }
}
