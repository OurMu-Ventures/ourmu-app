import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";

// A minimal MCP client for tests: sends one current-protocol request to a
// server built for the test and returns the JSON-RPC answer.

const URL = "https://partners.example.org/api/mcp";
const VERSION = "2026-07-28";

const envelope = {
  "io.modelcontextprotocol/protocolVersion": VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function send(
  server: () => McpServer,
  method: string,
  params: Record<string, unknown>,
  toolName?: string,
) {
  const handler = createMcpHandler(server, { maxSubscriptions: 0 });
  const response = await handler.fetch(
    new Request(URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": VERSION,
        "mcp-method": method,
        ...(toolName ? { "mcp-name": toolName } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: { ...params, _meta: envelope },
      }),
    }),
  );
  const text = await response.text();
  return { status: response.status, text, json: JSON.parse(text) };
}

export type ListedTool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: {
    type: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  annotations?: Record<string, boolean>;
};

/** `tools/list` as an agent receives it, with the size of the answer in bytes. */
export async function listTools(server: () => McpServer) {
  const { text, json } = await send(server, "tools/list", {});
  return {
    tools: json.result.tools as ListedTool[],
    bytes: Buffer.byteLength(text),
  };
}

export type CalledTool = {
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/**
 * `tools/call`: the tool result an agent receives, or the JSON-RPC error when
 * the server refused the call before it reached a tool.
 */
export async function callTool(
  server: () => McpServer,
  name: string,
  args: Record<string, unknown>,
): Promise<{ result?: CalledTool; error?: { code: number; message: string } }> {
  const { json } = await send(
    server,
    "tools/call",
    { name, arguments: args },
    name,
  );
  return { result: json.result, error: json.error };
}
