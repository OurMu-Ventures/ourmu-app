import type { ActionState } from "@/lib/validation";

// What a command returns to its caller: a Server Action (which maps it to the
// legacy ActionState, a redirect or a thrown error) or an MCP tool. Pure: no
// server imports, so tool metadata and tests can use it freely.

export type SensitiveAction = NonNullable<ActionState["sensitiveAction"]>;

/** Values only the GUI may show (raw invite or sign-in links). Never sent to an agent. */
export type CommandWebOnly = { sensitiveAction: SensitiveAction };

export type CommandSuccess<T> = {
  ok: true;
  message: string;
  /** Every id the wrapper needs (redirect targets, signed URLs, previews). */
  data: T;
  webOnly?: CommandWebOnly;
  /** Follow-up work the caller performs after success, such as a global sign-out. */
  effects?: string[];
};

export type CommandFailure = {
  ok: false;
  /** Stable machine-readable code, lower snake case. */
  code: string;
  /** Plain-language message, safe to show to the person or the agent. */
  message: string;
  fieldErrors?: Record<string, string[]>;
  /** Support reference (a request id) when the message quotes one. */
  reference?: string;
  /** True when trying the same call again later may succeed (nothing was changed). */
  retryable?: boolean;
};

export type CommandResult<T = undefined> = CommandSuccess<T> | CommandFailure;

/** The caller must sign the user out of every session (web) or revoke their agent grants (MCP). */
export const EFFECT_SIGN_OUT_EVERYWHERE = "sign_out_everywhere";

export function ok(message: string): CommandSuccess<undefined>;
export function ok<T>(
  message: string,
  data: T,
  extras?: { webOnly?: CommandWebOnly; effects?: string[] },
): CommandSuccess<T>;
export function ok<T>(
  message: string,
  data?: T,
  extras: { webOnly?: CommandWebOnly; effects?: string[] } = {},
): CommandSuccess<T | undefined> {
  return {
    ok: true,
    message,
    data,
    ...(extras.webOnly ? { webOnly: extras.webOnly } : {}),
    ...(extras.effects?.length ? { effects: [...extras.effects] } : {}),
  };
}

export function fail(
  code: string,
  message: string,
  extras: {
    fieldErrors?: Record<string, string[]>;
    reference?: string;
    retryable?: boolean;
  } = {},
): CommandFailure {
  return {
    ok: false,
    code,
    message,
    ...(extras.fieldErrors ? { fieldErrors: extras.fieldErrors } : {}),
    ...(extras.reference ? { reference: extras.reference } : {}),
    ...(extras.retryable ? { retryable: true } : {}),
  };
}

/**
 * The legacy shape Server Actions return to forms. Carries exactly the keys
 * the actions set today: `fieldErrors` only on failure, `sensitiveAction`
 * only on success, and neither key when absent.
 */
export function toActionState(result: CommandResult<unknown>): ActionState {
  if (result.ok) {
    return {
      ok: true,
      message: result.message,
      ...(result.webOnly?.sensitiveAction
        ? { sensitiveAction: result.webOnly.sensitiveAction }
        : {}),
    };
  }
  return {
    ok: false,
    message: result.message,
    ...(result.fieldErrors ? { fieldErrors: result.fieldErrors } : {}),
  };
}

/** The same result without its GUI-only values. Used on every MCP tool result. */
export function withoutWebOnly<T>(result: CommandResult<T>): CommandResult<T> {
  if (!result.ok || !("webOnly" in result)) return result;
  const rest: CommandSuccess<T> = { ...result };
  delete rest.webOnly;
  return rest;
}
