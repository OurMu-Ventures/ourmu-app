import { adminCoreToolMeta } from "@/lib/mcp/tools/admin-core.meta";
import { adminMoneyToolMeta } from "@/lib/mcp/tools/admin-money.meta";
import { agentToolMeta } from "@/lib/mcp/tools/agent.meta";
import { maturityToolMeta } from "@/lib/mcp/tools/maturity.meta";
import { onboardingProfileToolMeta } from "@/lib/mcp/tools/onboarding-profile.meta";
import { partnerInvestingToolMeta } from "@/lib/mcp/tools/partner-investing.meta";
import type { ToolMeta, ToolRole } from "@/lib/mcp/types";

// Every tool's metadata, by area. Pure data: the parity guard and the budget
// tests read this without loading any server code.

export const TOOL_AREAS = [
  "agent",
  "onboarding-profile",
  "partner-investing",
  "admin-money",
  "maturity",
  "admin-core",
] as const;
export type ToolArea = (typeof TOOL_AREAS)[number];

export const TOOL_META_BY_AREA: Record<ToolArea, readonly ToolMeta[]> = {
  agent: agentToolMeta,
  "onboarding-profile": onboardingProfileToolMeta,
  "partner-investing": partnerInvestingToolMeta,
  "admin-money": adminMoneyToolMeta,
  maturity: maturityToolMeta,
  "admin-core": adminCoreToolMeta,
};

/** Every tool, in the stable order it is listed to agents. */
export const ALL_TOOL_META: readonly ToolMeta[] = TOOL_AREAS.flatMap(
  (area) => TOOL_META_BY_AREA[area],
);

/** The tools a caller of this role is offered. An administrator gets both sets. */
export function toolMetaFor(role: "investor" | "admin"): ToolMeta[] {
  const roles: ToolRole[] = role === "admin" ? ["partner", "admin"] : ["partner"];
  return ALL_TOOL_META.filter((meta) => roles.includes(meta.role));
}
