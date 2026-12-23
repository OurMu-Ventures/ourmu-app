import type { Metadata } from "next";
import { AgentAccessAdmin } from "@/components/AgentAccess";
import {
  BankInstructionsForm,
  MaturityEmailContactsForm,
} from "@/components/forms";
import { requireAdmin } from "@/lib/auth";
import { getMcpEnv } from "@/lib/env";
import { getMcpSettings, listGrants, recentCalls } from "@/lib/mcp/store";
import { getAdminSettings } from "@/lib/queries/settings";
import { createAdminClient } from "@/lib/supabase/admin";
export const metadata: Metadata = { title: "Settings" };

export default async function SettingsPage() {
  await requireAdmin();
  const { bankInstructions: data, maturityEmailSettings: maturitySettings } =
    await getAdminSettings(createAdminClient());
  // Agent access. The panel exists only where agent access is deployed.
  const agentAccess = getMcpEnv().enabled
    ? await Promise.all([getMcpSettings(), listGrants(), recentCalls({ limit: 50 })])
        .then(([settings, grants, calls]) => ({ settings, grants, calls }))
        .catch(() => "unavailable" as const)
    : null;
  return (
    <>
      <p className="eyebrow">Operational configuration</p>
      <h1 className="page-title">Settings</h1>
      {data && (
        <div className="notice">
          Active: {data.bank_name} · {data.account_name} · {data.account_number}
        </div>
      )}
      <div className="card" style={{ marginBottom: "1rem" }}>
        <h2>Maturity email contacts</h2>
        <MaturityEmailContactsForm
          contacts={maturitySettings?.contacts ?? []}
          enabled={maturitySettings?.enabled ?? false}
        />
      </div>
      <div className="card" style={{ marginBottom: "1rem" }}>
        <h2>Receiving bank instructions</h2>
        <BankInstructionsForm />
      </div>
      {agentAccess && (
        <div className="card" style={{ marginBottom: "1rem" }} id="agent-access">
          <h2>Agent access</h2>
          {agentAccess === "unavailable" ? (
            <p className="notice" role="alert">
              Agent access settings are unavailable right now.
            </p>
          ) : (
            <AgentAccessAdmin
              settings={agentAccess.settings}
              grants={agentAccess.grants}
              calls={agentAccess.calls}
            />
          )}
        </div>
      )}
    </>
  );
}
