"use client";

import { useActionState } from "react";

import {
  approveAgentAccess,
  denyAgentAccess,
} from "@/app/(public)/oauth/consent/[authorizationId]/actions";
import { StateMessage } from "@/components/StateMessage";
import { PendingButton } from "@/components/ui/pending-button";
import { initialActionState } from "@/lib/validation";

// Approve and Deny for the consent screen. Deny is always offered; Approve
// only when the server decided this person may approve this app. An
// administrator approves with a fresh code from their authenticator app.
export function AgentConsentForms({
  authorizationId,
  canApprove,
  needsCode,
}: {
  authorizationId: string;
  canApprove: boolean;
  needsCode: boolean;
}) {
  const [approveState, approve] = useActionState(
    approveAgentAccess,
    initialActionState,
  );
  const [denyState, deny] = useActionState(denyAgentAccess, initialActionState);
  return (
    <>
      {canApprove && (
        <form className="form" action={approve}>
          <input type="hidden" name="authorizationId" value={authorizationId} />
          {needsCode && (
            <label>
              Six-digit code from your authenticator app
              <input
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                required
                aria-invalid={approveState.fieldErrors?.code ? true : undefined}
              />
            </label>
          )}
          <PendingButton pendingLabel="Connecting…">
            Approve and connect
          </PendingButton>
          <StateMessage state={approveState} />
        </form>
      )}
      <form className="form" action={deny} style={{ marginTop: "1rem" }}>
        <input type="hidden" name="authorizationId" value={authorizationId} />
        <PendingButton variant="secondary" pendingLabel="Cancelling…">
          Deny
        </PendingButton>
        <StateMessage state={denyState} />
      </form>
    </>
  );
}
