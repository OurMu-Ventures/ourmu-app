import type { CommandResult } from "@/lib/commands/result";

// Helpers for the web side of a command: what a thin Server Action needs
// besides the context itself. Pure: no server imports.
//
// The context is built in the action, right after requireInvestor() /
// requireAdmin(), with the factory in "@/lib/commands/context" (the one named
// in that module's header), which may be used only under src/actions and
// src/app. The action hands the factory the server functions it already
// imports, so cookies and headers are read lazily, at the point the command
// asks, exactly where the action read them before:
//
//   const profile = await requireAdmin();
//   const ctx = <factory>.admin(profile, { createAdminClient, createClient, requestId });
//   return toActionState(await someCommand(ctx, input));

/**
 * For actions whose contract is to throw: returns the command's data, or
 * throws an Error carrying the failure message (what the action threw before).
 */
export function dataOrThrow<T>(result: CommandResult<T>): T {
  if (!result.ok) throw new Error(result.message);
  return result.data;
}
