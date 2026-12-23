"use client";

import { useActionState } from "react";

import {
  adminRevokeAgentAccess,
  adminRevokeAllAgentAccess,
  revokeOwnAgentAccess,
  setAgentAccessEnabled,
} from "@/actions/agent-access";
import { ActionButton } from "@/components/ActionButton";
import { StateMessage } from "@/components/StateMessage";
import { initialActionState } from "@/lib/validation";

// Forms for managing connected AI apps ("agents"): a partner's own on the
// profile page, and everyone's in Admin → Settings → Agent access.

export function RevokeOwnAgentForm({ clientId }: { clientId: string }) {
  const [state, action] = useActionState(
    revokeOwnAgentAccess,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="clientId" value={clientId} />
      <ActionButton danger>Disconnect</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function AdminRevokeAgentForm({
  userId,
  clientId,
}: {
  userId: string;
  clientId: string;
}) {
  const [state, action] = useActionState(
    adminRevokeAgentAccess,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="userId" value={userId} />
      <input type="hidden" name="clientId" value={clientId} />
      <ActionButton danger>Revoke</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function RevokeAllAgentsForm() {
  const [state, action] = useActionState(
    adminRevokeAllAgentAccess,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <p className="muted">
        Disconnects every app from every account at once. Each person must
        approve their app again before it can act for them.
      </p>
      <label>
        Type REVOKE ALL
        <input name="confirmation" autoComplete="off" required />
      </label>
      <ActionButton danger>Revoke all agent access</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function AgentAccessSwitchForm({ enabled }: { enabled: boolean }) {
  const [state, action] = useActionState(
    setAgentAccessEnabled,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="enabled" value={enabled ? "false" : "true"} />
      <p>
        Agent access is <strong>{enabled ? "on" : "off"}</strong>.{" "}
        {enabled
          ? "Approved apps can act for their accounts. Switching it off stops every app at once, without disconnecting them."
          : "No app can connect or act for anyone."}
      </p>
      <ActionButton danger={enabled}>
        {enabled ? "Switch agent access off" : "Switch agent access on"}
      </ActionButton>
      <StateMessage state={state} />
    </form>
  );
}
