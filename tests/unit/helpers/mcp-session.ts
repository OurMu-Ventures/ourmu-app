import {
  mcpContext,
  type CommandDb,
  type CommandProfile,
} from "@/lib/commands/context";
import type { McpSession } from "@/lib/mcp/session";
import type { McpActor, ToolCtx, ToolRole } from "@/lib/mcp/types";

// Sessions for tests of tools and commands on the agent channel. Tests may
// build contexts directly; application code may not (see
// command-context.test.ts).

export const PARTNER_ID = "b0000000-0000-4000-8000-000000000001";
export const OTHER_PARTNER_ID = "b0000000-0000-4000-8000-000000000002";
export const ADMIN_ID = "a0000000-0000-4000-8000-000000000001";
export const CLIENT_ID = "c0000000-0000-4000-8000-000000000001";

export function testProfile(
  role: "investor" | "admin",
  overrides: Partial<CommandProfile> = {},
): CommandProfile {
  return {
    id: role === "admin" ? ADMIN_ID : PARTNER_ID,
    role,
    access_status: "active",
    legal_name: role === "admin" ? "Test Admin" : "Test Partner",
    email: role === "admin" ? "admin@example.com" : "partner@example.com",
    phone: "+256700000000",
    date_of_birth: "1990-01-01",
    address: "Example address",
    district: "Kampala",
    country: "Uganda",
    kyc_status: "verified",
    is_test: false,
    investment_limit_ugx: null,
    onboarding_completed_at: null,
    ...overrides,
  } as CommandProfile;
}

export type TestSessionOptions = {
  role?: "investor" | "admin";
  mfa?: boolean;
  /** The service-role client every `ctx.db` read returns. */
  db?: unknown;
  profile?: Partial<CommandProfile>;
  /** The request's abort signal, as auth.ts keeps it on the session. */
  signal?: AbortSignal;
};

/** An McpSession like the one src/lib/mcp/auth.ts builds, over a fake database. */
export function testSession(options: TestSessionOptions = {}): McpSession & {
  contexts: { role: ToolRole; confirmationConsumed: boolean }[];
  /** The signal each context was asked for with, in the same order. */
  contextSignals: (AbortSignal | undefined)[];
} {
  const role = options.role ?? "investor";
  const profile = testProfile(role, options.profile);
  const actor: McpActor = {
    userId: profile.id,
    role,
    profile,
    clientId: CLIENT_ID,
    clientName: "Test Agent",
    grantId: "d0000000-0000-4000-8000-000000000001",
    sessionId: "e0000000-0000-4000-8000-000000000001",
    mfa: options.mfa ?? role === "admin",
    userAgent: "mcp/Test Agent test-client/1.0",
    ipFingerprint: "\\xabcdef",
  };
  const contexts: { role: ToolRole; confirmationConsumed: boolean }[] = [];
  const contextSignals: (AbortSignal | undefined)[] = [];
  return {
    actor,
    contexts,
    contextSignals,
    ...(options.signal ? { signal: options.signal } : {}),
    contextFor<R extends ToolRole>(
      toolRole: R,
      call: {
        confirmationConsumed: boolean;
        newRequestId: () => string;
        signal?: AbortSignal;
      },
    ) {
      contexts.push({
        role: toolRole,
        confirmationConsumed: call.confirmationConsumed,
      });
      contextSignals.push(call.signal);
      // As in auth.ts: only the signal given for this call reaches the context.
      const input = {
        profile,
        clientId: actor.clientId,
        createAdminClient: () => (options.db ?? {}) as CommandDb,
        mfa: actor.mfa,
        confirmationConsumed: call.confirmationConsumed,
        evidence: {
          userAgent: actor.userAgent,
          ipFingerprint: actor.ipFingerprint,
        },
        newRequestId: call.newRequestId,
        ...(call.signal ? { signal: call.signal } : {}),
      };
      return (
        toolRole === "admin"
          ? mcpContext.admin(input)
          : mcpContext.investor(input)
      ) as ToolCtx<R>;
    },
  };
}

/** A context for calling a command or handler directly, outside `runTool`. */
export function testContext<R extends ToolRole>(
  toolRole: R,
  options: TestSessionOptions & {
    confirmationConsumed?: boolean;
    requestIds?: string[];
  } = {},
): ToolCtx<R> {
  const ids = [...(options.requestIds ?? [])];
  let made = 0;
  return testSession({
    role: toolRole === "admin" ? "admin" : (options.role ?? "investor"),
    ...options,
  }).contextFor(toolRole, {
    confirmationConsumed: options.confirmationConsumed ?? false,
    newRequestId: () => ids.shift() ?? `request-${(made += 1)}`,
  });
}

/**
 * A recording stand-in for the service-role client. Every `from(table)`
 * returns a chain that records its calls and resolves to what `answer` gives
 * for it; `rpc(name, args)` is recorded the same way.
 */
export type RecordedQuery = {
  table: string;
  calls: { method: string; args: unknown[] }[];
};

export function recordingDb(
  answer: (
    query: RecordedQuery | { rpc: string; args: unknown },
  ) => unknown = () => ({
    data: null,
    error: null,
  }),
) {
  const queries: RecordedQuery[] = [];
  const rpcs: { rpc: string; args: unknown }[] = [];
  const from = (table: string) => {
    const query: RecordedQuery = { table, calls: [] };
    queries.push(query);
    const chain: Record<string, unknown> = {};
    const proxy: unknown = new Proxy(chain, {
      get(_, method: string) {
        if (method === "then") {
          const result = Promise.resolve(answer(query));
          return result.then.bind(result);
        }
        return (...args: unknown[]) => {
          query.calls.push({ method, args });
          return proxy;
        };
      },
    });
    return proxy;
  };
  const rpc = async (name: string, args: unknown) => {
    const call = { rpc: name, args };
    rpcs.push(call);
    return answer(call);
  };
  return { db: { from, rpc }, queries, rpcs };
}

/** The filters a recorded query applied, as `[method, column, value]`. */
export function filtersOf(query: RecordedQuery) {
  return query.calls
    .filter((call) => ["eq", "in", "neq", "is"].includes(call.method))
    .map((call) => [call.method, ...call.args]);
}
