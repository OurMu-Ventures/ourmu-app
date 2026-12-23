import { z } from "zod";

import { fail, type CommandFailure } from "@/lib/commands/result";
import { MCP_READ_PAGE_MAX } from "@/lib/mcp/limits";

// Paging for list tools. Pure: zod only, so tool metadata can use the input
// fields. A list tool takes `limit` (at most 100) and an opaque `cursor`, and
// answers `{ items, next_cursor }`; `next_cursor` is null on the last page.

export const DEFAULT_PAGE_SIZE = 25;

/** Spread into a list tool's input schema: `z.object({ ...pageInput, status: … })`. */
export const pageInput = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(MCP_READ_PAGE_MAX)
    .optional()
    .describe(`Rows to return, 1 to ${MCP_READ_PAGE_MAX}. Default ${DEFAULT_PAGE_SIZE}.`),
  cursor: z
    .string()
    .min(1)
    .max(400)
    .optional()
    .describe("next_cursor from the previous page. Leave out for the first page."),
};

export type PageInput = { limit?: number; cursor?: string };
export type Page<T> = { items: T[]; next_cursor: string | null };

/** The page size a call asked for, clamped to 1..100. */
export function pageLimit(input: PageInput, fallback = DEFAULT_PAGE_SIZE) {
  const limit = input.limit ?? fallback;
  return Math.min(Math.max(Math.trunc(limit), 1), MCP_READ_PAGE_MAX);
}

type CursorValue = string | number | boolean | null;
/** The position after the last row of a page, for example `{ at, id }` or `{ offset }`. */
export type CursorPosition = Record<string, CursorValue>;

/** Opaque to the agent: base64url of the position. */
export function encodeCursor(position: CursorPosition) {
  return Buffer.from(JSON.stringify(position), "utf8").toString("base64url");
}

/**
 * The position a cursor holds, or null when it is missing or not one of ours.
 * A list tool must tell the two apart: no cursor is the first page, but a
 * cursor that cannot be read is an error (`if (input.cursor && !position)
 * return invalidCursor()`), never a silent restart at the first page.
 */
export function decodeCursor(cursor: string | undefined): CursorPosition | null {
  if (!cursor) return null;
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    );
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    for (const item of Object.values(value)) {
      if (item !== null && !["string", "number", "boolean"].includes(typeof item)) {
        return null;
      }
    }
    return value as CursorPosition;
  } catch {
    return null;
  }
}

/**
 * The row offset a cursor holds: 0 when there is no cursor (the first page),
 * and null when the cursor is not one this server issued (cut short, altered,
 * or from another tool). Answer null with `invalidCursor()`; restarting at
 * the first page instead would make the agent count rows twice or loop.
 */
export function cursorOffset(cursor: string | undefined): number | null {
  if (cursor === undefined) return 0;
  const offset = decodeCursor(cursor)?.offset;
  return typeof offset === "number" && Number.isSafeInteger(offset) && offset > 0
    ? offset
    : null;
}

/** The answer of a list tool to a cursor it cannot read. */
export function invalidCursor(): CommandFailure {
  return fail(
    "invalid_cursor",
    "That cursor is not valid. Pass next_cursor exactly as the previous page returned it, or leave cursor out to start from the first page.",
    { fieldErrors: { cursor: ["Not a cursor this tool returned."] } },
  );
}

/**
 * Turns `limit + 1` fetched rows into a page. Fetch one row more than the
 * limit; if it arrives there is a next page, and `positionOf` the last row
 * kept becomes its cursor.
 */
export function pageOf<T>(
  rows: T[],
  limit: number,
  positionOf: (lastRow: T) => CursorPosition,
): Page<T> {
  if (rows.length <= limit) return { items: rows, next_cursor: null };
  const items = rows.slice(0, limit);
  return { items, next_cursor: encodeCursor(positionOf(items[items.length - 1])) };
}

/** A page of an offset-ordered query: fetch `range(offset, offset + limit)` (inclusive, so one extra). */
export function offsetPage<T>(rows: T[], limit: number, offset: number): Page<T> {
  return pageOf(rows, limit, () => ({ offset: offset + limit }));
}
