import "server-only";

import { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";

import type { McpSession } from "@/lib/mcp/session";
import {
  runTool,
  toCallToolResult,
  toolRegistration,
  type Tool,
} from "@/lib/mcp/tool";
import { toolsFor } from "@/lib/mcp/tools/registry";

// Builds the MCP server for one verified caller. Stateless and cheap: it
// registers the caller's tools and makes no database call. A partner's agent
// is offered the partner tools; an administrator's agent both sets.

export const MCP_SERVER_NAME = "ourmu-partner-portal";
export const MCP_SERVER_VERSION = "1.0.0";

const INSTRUCTIONS =
  "OURMU partner portal. Tools act as the signed-in account holder and every call is recorded. " +
  "Amounts are Ugandan shillings; times are East Africa Time. " +
  "Results are JSON with status ok, error or confirmation_required. On error, read code and message; when retry_after_seconds is given, wait that long. " +
  "A tool that answers confirmation_required has changed nothing: show the person the summary, ask them for the code emailed to them, and repeat the same call with confirmation { id, code }. Never guess a code. " +
  "Write tools take an optional idempotency_key; reuse the same key when repeating a call that may already have gone through.";

/**
 * The tool's arguments as they are listed to agents, with validation left to
 * the tool wrapper. The SDK would otherwise reject bad arguments itself, with
 * a message that has no code or field list and no entry in the call log
 * rules; `runTool` validates with the same zod schema and answers in the
 * portal's own error shape.
 */
function listedSchema(schema: z.ZodObject) {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      validate: (value: unknown) => ({ value }),
    },
  } as unknown as z.ZodObject;
}

function register(server: McpServer, tool: Tool, session: McpSession) {
  const registration = toolRegistration(tool.meta);
  server.registerTool(
    tool.meta.name,
    { ...registration, inputSchema: listedSchema(registration.inputSchema) },
    async (args: unknown) => toCallToolResult(await runTool(tool, session, args)),
  );
}

export function buildServerFor(session: McpSession): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      instructions: INSTRUCTIONS,
      // The tool list only changes on deploy.
      capabilities: { tools: { listChanged: false } },
    },
  );
  for (const tool of toolsFor(session.actor.role)) {
    register(server, tool, session);
  }
  return server;
}
