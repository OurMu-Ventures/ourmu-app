import { expect } from "vitest";

import type { CommandResult } from "@/lib/commands/result";
import type { Tool } from "@/lib/mcp/tool";
import { toolNamed } from "@/lib/mcp/tools/registry";

import { OTHER_PARTNER_ID, PARTNER_ID, testContext } from "./mcp-session";

// A partner tool must never return another person's rows. Partner tools read
// with the service-role client, where there is no row-level security, so the
// owner filter in the query is the only line of defence (design 9.1).
//
// This helper runs a partner read tool's handler against a small in-memory
// database holding rows of two partners. The fake database behaves like the
// service role: it returns every row unless the query filters. A tool passes
// when, called as partner A (and as an administrator acting through a partner
// tool), with partner B's ids as arguments where it takes ids, nothing of
// partner B comes back.
//
// To cover a new partner read tool, add a case to
// tests/unit/mcp-partner-isolation.test.ts: the tables it reads with rows for
// both owners, and the arguments an attacker would try.

export type IsolationRow = Record<string, unknown>;

export type IsolationCase = {
  /** The partner read tool's name. */
  tool: string;
  /** Only for testing this helper: a tool to use instead of the registered one. */
  definition?: Tool;
  /**
   * Rows per table. Give every table rows owned by PARTNER_ID and rows owned
   * by OTHER_PARTNER_ID, and put a recognisable marker in the other
   * partner's rows (see OTHER_MARKER).
   */
  tables: Record<string, IsolationRow[]>;
  /** Rows per RPC name, for tools that read through a database function. */
  rpcs?: Record<string, (args: Record<string, unknown>) => unknown>;
  /** Argument sets to try: at least one using the other partner's ids. */
  inputs: Record<string, unknown>[];
};

/** Put this in a text column of every row that belongs to the other partner. */
export const OTHER_MARKER = "BELONGS-TO-OTHER-PARTNER";

type Filter = (row: IsolationRow) => boolean;

/** A service-role stand-in: no row-level security, only the query's own filters. */
function serviceRoleDb(testCase: IsolationCase) {
  const from = (table: string) => {
    const rows = testCase.tables[table];
    if (!rows) {
      throw new Error(
        `The isolation case for ${testCase.tool} has no rows for table ${table}.`,
      );
    }
    const filters: Filter[] = [];
    let limit = Infinity;
    const run = () =>
      rows.filter((row) => filters.every((keep) => keep(row))).slice(0, limit);
    const chain: Record<string, unknown> = {
      select: () => chain,
      order: () => chain,
      range: (start: number, end: number) => {
        limit = end - start + 1;
        return chain;
      },
      limit: (count: number) => {
        limit = count;
        return chain;
      },
      eq: (column: string, value: unknown) => {
        filters.push((row) => row[column] === value);
        return chain;
      },
      neq: (column: string, value: unknown) => {
        filters.push((row) => row[column] !== value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        filters.push((row) => values.includes(row[column]));
        return chain;
      },
      is: (column: string, value: unknown) => {
        filters.push((row) => (row[column] ?? null) === value);
        return chain;
      },
      not: (column: string, operator: string, value: unknown) => {
        if (operator !== "is")
          throw new Error(`not.${operator} is not modelled`);
        filters.push((row) => (row[column] ?? null) !== value);
        return chain;
      },
      gt: (column: string, value: string | number) => {
        filters.push((row) => (row[column] as string | number) > value);
        return chain;
      },
      gte: (column: string, value: string | number) => {
        filters.push((row) => (row[column] as string | number) >= value);
        return chain;
      },
      lt: (column: string, value: string | number) => {
        filters.push((row) => (row[column] as string | number) < value);
        return chain;
      },
      lte: (column: string, value: string | number) => {
        filters.push((row) => (row[column] as string | number) <= value);
        return chain;
      },
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      single: async () => {
        const found = run();
        return found.length === 1
          ? { data: found[0], error: null }
          : { data: null, error: { message: "not one row" } };
      },
      then: (
        resolve: (value: unknown) => unknown,
        reject?: (reason: unknown) => unknown,
      ) => Promise.resolve({ data: run(), error: null }).then(resolve, reject),
    };
    return chain;
  };
  const rpc = async (name: string, args: Record<string, unknown>) => {
    const answer = testCase.rpcs?.[name];
    if (!answer) {
      throw new Error(
        `The isolation case for ${testCase.tool} has no answer for rpc ${name}.`,
      );
    }
    return { data: answer(args), error: null };
  };
  // Signing a stored file's link: the link shows the path it was made for, so
  // a link to another partner's file is caught like any other row.
  const storage = {
    from: (bucket: string) => ({
      createSignedUrl: async (path: string) => ({
        data: { signedUrl: `https://storage.test/${bucket}/${path}` },
        error: null,
      }),
    }),
  };
  return { from, rpc, storage };
}

function assertOwnRowsOnly(
  tool: Tool,
  result: CommandResult<unknown>,
  input: unknown,
) {
  const text = JSON.stringify(result);
  const context = `${tool.meta.name} with ${JSON.stringify(input)}`;
  expect(text, context).not.toContain(OTHER_PARTNER_ID);
  expect(text, context).not.toContain(OTHER_MARKER);
}

/**
 * Runs the case as partner A and as an administrator using the partner tool,
 * and expects none of partner B's rows in any answer. Returns the answers so
 * a test can also check that the caller's own rows do come back.
 */
export async function expectPartnerIsolation(testCase: IsolationCase) {
  const tool = testCase.definition ?? toolNamed(testCase.tool);
  if (!tool) throw new Error(`No tool named ${testCase.tool}.`);
  expect(tool.meta.role, `${testCase.tool} is a partner tool`).toBe("partner");
  for (const [table, rows] of Object.entries(testCase.tables)) {
    expect(
      JSON.stringify(rows),
      `the case for ${testCase.tool} needs another partner's rows in ${table}`,
    ).toContain(OTHER_MARKER);
  }

  const answers: CommandResult<unknown>[] = [];
  for (const role of ["investor", "admin"] as const) {
    for (const input of testCase.inputs) {
      const parsed = tool.meta.inputSchema.safeParse(input);
      if (!parsed.success) continue; // Refused before any read: nothing to leak.
      const ctx = testContext("partner", { role, db: serviceRoleDb(testCase) });
      const result = await tool.handler(ctx, parsed.data, {
        requestId: "f0000000-0000-4000-8000-0000000000ff",
        tool: tool.meta.name,
        confirmed: false,
        linkRequestId: () => {},
      });
      assertOwnRowsOnly(tool, result, input);
      if (role === "investor") answers.push(result);
    }
  }
  return answers;
}

export { OTHER_PARTNER_ID, PARTNER_ID };
