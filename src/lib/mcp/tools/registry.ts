import "server-only";

import type { Tool } from "@/lib/mcp/tool";
import { adminCoreTools } from "@/lib/mcp/tools/admin-core";
import { adminMoneyTools } from "@/lib/mcp/tools/admin-money";
import { agentTools } from "@/lib/mcp/tools/agent";
import { maturityTools } from "@/lib/mcp/tools/maturity";
import { ALL_TOOL_META, toolMetaFor } from "@/lib/mcp/tools/meta";
import { onboardingProfileTools } from "@/lib/mcp/tools/onboarding-profile";
import { partnerInvestingTools } from "@/lib/mcp/tools/partner-investing";

// Every tool with its handler. Checked once when the module loads: each
// declared tool has exactly one handler and no handler is undeclared.

const byName = new Map<string, Tool>();
for (const tool of [
  ...agentTools,
  ...onboardingProfileTools,
  ...partnerInvestingTools,
  ...adminMoneyTools,
  ...maturityTools,
  ...adminCoreTools,
]) {
  if (byName.has(tool.meta.name)) {
    throw new Error(`Tool ${tool.meta.name} has two handlers.`);
  }
  byName.set(tool.meta.name, tool);
}
for (const meta of ALL_TOOL_META) {
  if (byName.get(meta.name)?.meta !== meta) {
    throw new Error(`Tool ${meta.name} is declared but has no handler.`);
  }
}
if (byName.size !== ALL_TOOL_META.length) {
  const declared = new Set(ALL_TOOL_META.map((meta) => meta.name));
  const extra = [...byName.keys()].filter((name) => !declared.has(name));
  throw new Error(`Tools with a handler but no listed metadata: ${extra.join(", ")}.`);
}

/** The tools a caller of this role may use, in listing order. */
export function toolsFor(role: "investor" | "admin"): Tool[] {
  return toolMetaFor(role).map((meta) => byName.get(meta.name)!);
}

/** One tool by name, or undefined. */
export function toolNamed(name: string): Tool | undefined {
  return byName.get(name);
}
