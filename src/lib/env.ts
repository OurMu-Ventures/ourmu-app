import "server-only";

import { z } from "zod";

import {
  MCP_ADMIN_GRANT_MAX_AGE_DAYS_DEFAULT,
  MCP_TRUSTED_REDIRECT_HOSTS_DEFAULT,
} from "@/lib/mcp/limits";

const publicSchema = z.object({
  NEXT_PUBLIC_APP_URL: z.url(),
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: z.string().min(20),
});

const serverSchema = publicSchema.extend({
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  IDENTITY_MASTER_KEY_BASE64: z.string().min(40),
  CRON_SECRET: z.string().min(32),
  RESEND_API_KEY: z.string().optional(),
  RESEND_FROM_EMAIL: z.string().min(3),
  ALLOW_MANUAL_TEST_LINKS: z.enum(["true", "false"]).default("false"),
  LEGAL_PRIVACY_VERSION: z.string().min(1),
  AGREEMENT_PLACEHOLDER_BLOCK: z.enum(["true", "false"]).default("true"),
});

export type PublicEnv = z.infer<typeof publicSchema>;
export type ServerEnv = z.infer<typeof serverSchema>;

export function getPublicEnv(): PublicEnv {
  return publicSchema.parse(process.env);
}

export function getServerEnv(): ServerEnv {
  return serverSchema.parse(process.env);
}

export function isEnvironmentConfigured() {
  return publicSchema.safeParse(process.env).success;
}

/** Personal newsletter contact details stay in server configuration, outside public source. */
export function getNewsletterContactEmail(): string {
  const result = z.email().safeParse(process.env.NEWSLETTER_CONTACT_EMAIL);
  return result.success ? result.data : "community@ourmu.org";
}

export type McpEnv = {
  /** MCP_ENABLED is exactly "true". Off by default: the route answers 404. */
  enabled: boolean;
  /** How long an administrator's approval of an agent counts as two-factor. */
  adminGrantMaxAgeDays: number;
  /** Redirect hosts an agent may come from without a warning, lower-case. */
  trustedRedirectHosts: string[];
};

/**
 * Agent access (MCP) settings. Optional with defaults, and read apart from the
 * required variables so a missing or malformed value can only switch agent
 * access off or back to a default, never break another part of the portal.
 */
export function getMcpEnv(): McpEnv {
  const days = Number(process.env.MCP_ADMIN_GRANT_MAX_AGE_DAYS);
  const hosts = (process.env.MCP_TRUSTED_REDIRECT_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host));
  return {
    enabled: process.env.MCP_ENABLED === "true",
    adminGrantMaxAgeDays:
      Number.isInteger(days) && days >= 1 && days <= 365
        ? days
        : MCP_ADMIN_GRANT_MAX_AGE_DAYS_DEFAULT,
    trustedRedirectHosts: hosts.length
      ? [...new Set(hosts)]
      : [...MCP_TRUSTED_REDIRECT_HOSTS_DEFAULT],
  };
}
