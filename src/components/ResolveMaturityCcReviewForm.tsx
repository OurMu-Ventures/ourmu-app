"use client";

import { useActionState } from "react";

import { resolveMaturityCcReview } from "@/actions/admin";
import { StateMessage } from "@/components/StateMessage";
import { PendingButton } from "@/components/ui/pending-button";
import { initialActionState } from "@/lib/validation";

export function ResolveMaturityCcReviewForm({ jobId }: { jobId: string }) {
  const [state, action] = useActionState(
    resolveMaturityCcReview,
    initialActionState,
  );

  return (
    <form action={action}>
      <input type="hidden" name="jobId" value={jobId} />
      <PendingButton variant="secondary" pendingLabel="Saving…">
        Mark CC reviewed
      </PendingButton>
      <StateMessage state={state} />
    </form>
  );
}
