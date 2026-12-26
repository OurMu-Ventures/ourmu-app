"use client";

import { DEFAULT_INVESTMENT_LIMIT_UGX } from "@/lib/investment-limits";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { CheckCircle2, ExternalLink } from "lucide-react";
import Link from "next/link";

import {
  acceptStandingTerms,
  confirmMaturityAmounts,
  fulfillMaturityInstruction,
  recordInPersonMaturityConfirmation,
  reopenMaturityInstruction,
  revokeStandingTerms,
  submitMaturityInstruction,
} from "@/actions/maturity";
import { ActionButton } from "@/components/ActionButton";
import { AmountInput } from "@/components/AmountInput";
import { StateMessage } from "@/components/StateMessage";
import { formatBpsPercent } from "@/lib/actual-returns";
import { amountRuleError, amountValue, groupAmount } from "@/lib/amount-input";
import { ugx } from "@/lib/format";
import {
  MATURITY_CHOICES,
  customWithdrawalError,
  maturitySplits,
  safeFulfilledSplits,
  requiresMaturityAmountConfirmation,
  UNAVAILABLE_MATURITY_AMOUNTS,
  type CustomMaturityBasis,
  type MaturityAmountAcceptance,
  type MaturityChoice,
} from "@/lib/maturity";
import { initialActionState } from "@/lib/validation";

export type SavedDestination = {
  id: string;
  channel: string;
  provider_label: string;
  account_name: string;
  account_last_four: string | null;
};

export type OpenCycleOption = {
  id: string;
  name: string;
  agreement_version_id: string;
  agreement_title: string;
  maturity_date?: string;
};

export type AssignedCycleOption = {
  id: string;
  name: string;
  maturity_date: string;
  agreement_version_id: string;
  agreement_title: string;
};

export function MaturityInstructionForm({
  limitUgx = DEFAULT_INVESTMENT_LIMIT_UGX,
  investmentId,
  principalUgx,
  returnUgx,
  returnBasis,
  actualReturnBps = null,
  savedDestinations,
  openCycles,
  assignedCycle,
  existingChoice,
  existingWithdrawalUgx,
  isRevision,
}: {
  limitUgx?: number;
  investmentId: string;
  principalUgx: number;
  // The recorded cycle return when it exists, otherwise the projection.
  returnUgx: number;
  returnBasis: "actual" | "projected";
  // The recorded cycle rate behind returnUgx; sent back so the server
  // rejects the choice if the displayed basis is stale.
  actualReturnBps?: number | null;
  savedDestinations: SavedDestination[];
  openCycles?: OpenCycleOption[];
  assignedCycle?: AssignedCycleOption | null;
  existingChoice?: MaturityChoice;
  existingWithdrawalUgx?: number | null;
  isRevision: boolean;
}) {
  const [state, action] = useActionState(
    submitMaturityInstruction,
    initialActionState,
  );
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    const element = form.current;
    const preserveValues = (event: Event) => event.preventDefault();
    element?.addEventListener("reset", preserveValues);
    return () => element?.removeEventListener("reset", preserveValues);
  }, []);
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.ok && state.message) {
      confirmation.current?.focus({ preventScroll: true });
      confirmation.current?.scrollIntoView?.({
        block: "center",
        behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")
          .matches
          ? "auto"
          : "smooth",
      });
    }
  }, [state]);
  const [selectedChoice, setChoice] = useState<MaturityChoice | "">(
    existingChoice ?? "",
  );
  const [withdrawal, setWithdrawal] = useState(
    existingWithdrawalUgx == null ? "" : groupAmount(String(existingWithdrawalUgx)),
  );
  const withdrawalAmount = amountValue(withdrawal);
  const basisLabel = returnBasis === "actual" ? "Actual" : "Projected";
  const total = principalUgx + returnUgx;
  const withdrawalError = [principalUgx, returnUgx].some(
    (amount) => !Number.isFinite(amount) || amount < 0,
  )
    ? "This investment total is unavailable. Please reload."
    : customWithdrawalError(withdrawalAmount, total, limitUgx);
  const customSplit = withdrawalError
    ? null
    : maturitySplits(
        principalUgx,
        returnUgx,
        "withdraw_roi_reinvest_principal",
        Number(withdrawalAmount),
      );
  const [useSaved, setUseSaved] = useState(savedDestinations.length > 0);
  const legacyCycles = openCycles ?? [];
  const resolvedCycle: AssignedCycleOption | null =
    assignedCycle ??
    (legacyCycles.length === 1
      ? {
          id: legacyCycles[0].id,
          name: legacyCycles[0].name,
          maturity_date: legacyCycles[0].maturity_date ?? "",
          agreement_version_id: legacyCycles[0].agreement_version_id,
          agreement_title: legacyCycles[0].agreement_title,
        }
      : null);
  const agreementAcceptance = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (agreementAcceptance.current)
      agreementAcceptance.current.checked = false;
  }, [resolvedCycle?.id, resolvedCycle?.agreement_version_id]);
  const hasActualReturn = returnBasis === "actual" && actualReturnBps !== null;
  const choice = hasActualReturn || selectedChoice === "withdraw_all" ? selectedChoice : "";
  const reinvestAvailable = hasActualReturn && Boolean(resolvedCycle);
  const needsPayout =
    choice === "withdraw_all" || choice === "withdraw_roi_reinvest_principal";
  const needsReinvest =
    choice === "withdraw_roi_reinvest_principal" || choice === "reinvest_all";

  return (
    <form className="form" action={action} ref={form}>
      {state.ok && state.message && (
        <div
          className="success"
          role="region"
          aria-label="Maturity choice saved"
          tabIndex={-1}
          ref={confirmation}
        >
          <h3>
            <CheckCircle2 aria-hidden="true" size={22} /> Your maturity choice
            is saved
          </h3>
          <p>{state.message}</p>
        </div>
      )}
      <input type="hidden" name="investmentId" value={investmentId} />
      <input type="hidden" name="expectedReturnBasis" value={returnBasis} />
      <input
        type="hidden"
        name="expectedActualReturnBps"
        value={returnBasis === "actual" ? (actualReturnBps ?? "") : ""}
      />
      <fieldset>
        <legend>Your maturity choice</legend>
        {MATURITY_CHOICES.filter((option) => hasActualReturn || option.value === "withdraw_all").map((option) => {
          const splits = maturitySplits(principalUgx, returnUgx, option.value);
          return (
            <label className="checkbox" key={option.value}>
              <input
                type="radio"
                name="choice"
                value={option.value}
                checked={choice === option.value}
                onChange={() => setChoice(option.value)}
                required
              />
              <span>
                <strong>{option.label}</strong> — {option.description}
                <br />
                <small className="muted">
                  {option.value === "withdraw_roi_reinvest_principal" ? (
                    "Enter your withdrawal amount below to see the split."
                  ) : (
                    <>
                      {basisLabel} payout {ugx(splits.payoutUgx)}
                      {hasActualReturn && (
                        <> · {basisLabel.toLowerCase()} reinvestment {ugx(splits.reinvestUgx)}</>
                      )}
                    </>
                  )}
                </small>
              </span>
            </label>
          );
        })}
      </fieldset>

      {choice === "withdraw_roi_reinvest_principal" && (
        <fieldset>
          <legend>Your withdrawal amount</legend>
          <p>
            Available {basisLabel.toLowerCase()} total:{" "}
            <strong>{ugx(total)}</strong>
          </p>
          {existingChoice === "withdraw_roi_reinvest_principal" &&
            existingWithdrawalUgx == null && (
              <p className="notice">
                Your recorded instruction withdraws ROI and reinvests principal.
                Enter an amount and submit to replace those original terms.
              </p>
            )}
          <label>
            Amount to withdraw (UGX)
            <AmountInput
              name="requestedWithdrawalUgx"
              value={withdrawal}
              onValueChange={setWithdrawal}
              error={withdrawalError ?? ""}
              required
              aria-describedby="withdrawal-help withdrawal-preview"
              aria-invalid={withdrawal !== "" && !!withdrawalError}
            />
          </label>
          <p id="withdrawal-preview" aria-live="polite">
            {customSplit ? (
              <>
                {basisLabel} payout {ugx(customSplit.payoutUgx)} ·{" "}
                {basisLabel.toLowerCase()} reinvestment{" "}
                {ugx(customSplit.reinvestUgx)}
              </>
            ) : (
              withdrawalError
            )}
          </p>
          <p id="withdrawal-help" className="muted">
            These amounts use the cycle&apos;s recorded actual return.
          </p>
        </fieldset>
      )}

      {needsPayout && (
        <fieldset>
          <legend>Where should the payout go?</legend>
          {savedDestinations.length > 0 && (
            <label className="checkbox">
              <input
                type="checkbox"
                checked={useSaved}
                onChange={(event) => setUseSaved(event.target.checked)}
              />
              <span>Use a saved destination</span>
            </label>
          )}
          {useSaved && savedDestinations.length > 0 ? (
            <label>
              Saved destination
              <select name="payoutDestinationId" required>
                {savedDestinations.map((destination) => (
                  <option key={destination.id} value={destination.id}>
                    {destination.channel === "bank" ? "Bank" : "Mobile money"} ·{" "}
                    {destination.provider_label} · {destination.account_name} ·
                    •••• {destination.account_last_four ?? "****"}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div className="form-grid">
              <label>
                Channel
                <select name="channel" required={!useSaved}>
                  <option value="">Select…</option>
                  <option value="bank">Bank</option>
                  <option value="mobile_money">Mobile money</option>
                </select>
              </label>
              <label>
                Bank or network
                <input name="providerLabel" autoComplete="off" />
              </label>
              <label>
                Account name
                <input name="accountName" autoComplete="off" />
              </label>
              <label>
                Account number or wallet
                <input name="accountReference" autoComplete="off" />
              </label>
            </div>
          )}
          <p className="muted">
            <small>
              Saved for future use. Only you and authorized admins can see these
              details.
            </small>
          </p>
          <label className="checkbox">
            <input
              name="destinationConfirmed"
              type="checkbox"
              value="yes"
              required
            />
            <span>I confirm this payout destination is correct.</span>
          </label>
        </fieldset>
      )}

      {needsReinvest &&
        (reinvestAvailable && resolvedCycle ? (
          <fieldset>
            <legend>Reinvestment destination</legend>
            <input
              type="hidden"
              name="targetCycleId"
              value={resolvedCycle.id}
            />
            <input
              type="hidden"
              name="expectedAgreementVersionId"
              value={resolvedCycle.agreement_version_id}
            />
            <p>
              Your reinvestment cycle: <strong>{resolvedCycle.name}</strong>
              {resolvedCycle.maturity_date
                ? ` · matures ${resolvedCycle.maturity_date}`
                : ""}
            </p>
            {choice === "reinvest_all" ? (
              <p className="notice">
                <strong>This is final.</strong> Your {ugx(total)} is reinvested
                as soon as you submit, and you cannot change or withdraw it
                until it matures. If the cycle is full or you are over your
                limit, nothing is reinvested and our team reviews your choice.
              </p>
            ) : (
              <p className="muted">
                <small>
                  The cycle is assigned automatically when your choice is
                  recorded. Saving does not reserve capacity; capacity and your
                  cumulative limit are rechecked during processing. If checks
                  fail, your instruction is held for staff resolution and never
                  moved to another cycle.
                </small>
              </p>
            )}
            <label className="checkbox">
              <input
                ref={agreementAcceptance}
                name="agreementAccepted"
                type="checkbox"
                value="yes"
                required
              />
              <span>
                I have read and accept the{" "}
                <Link
                  aria-label={`${resolvedCycle.agreement_title} (opens in a new tab)`}
                  className="agreement-acceptance-link"
                  href={`/participation-agreements/${resolvedCycle.agreement_version_id}?cycle=${resolvedCycle.id}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <span>{resolvedCycle.agreement_title}</span>
                  <ExternalLink
                    aria-hidden="true"
                    size={15}
                    strokeWidth={2.5}
                  />
                </Link>
                . This records a legally significant acceptance receipt.
              </span>
            </label>
          </fieldset>
        ) : (
          <p className="notice">
            Reinvestment is unavailable; no eligible cycle is open. Full
            withdrawal remains available.
          </p>
        ))}

      <ActionButton>
        {choice === "reinvest_all"
          ? "Reinvest now"
          : isRevision
            ? "Revise maturity choice"
            : "Record maturity choice"}
      </ActionButton>
      {!state.ok && <StateMessage state={state} />}
    </form>
  );
}

export function InPersonMaturityConfirmationForm({
  instructionId,
  expectedUpdatedAt,
  targetCycleId,
  reinvestUgx,
  partnerName,
  cycleName,
}: {
  instructionId: string;
  expectedUpdatedAt: string;
  targetCycleId: string;
  reinvestUgx: number;
  partnerName: string;
  cycleName: string;
}) {
  const [state, action] = useActionState(
    recordInPersonMaturityConfirmation,
    initialActionState,
  );
  return (
    <details>
      <summary>Record in-person confirmation</summary>
      <form className="form" action={action}>
        <input type="hidden" name="instructionId" value={instructionId} />
        <input type="hidden" name="expectedUpdatedAt" value={expectedUpdatedAt} />
        <input type="hidden" name="targetCycleId" value={targetCycleId} />
        <input type="hidden" name="reinvestUgx" value={reinvestUgx.toFixed(2)} />
        <p>
          {partnerName} · {ugx(reinvestUgx)} reinvestment into {cycleName}
        </p>
        <label>
          Date confirmed (Kampala)
          <input name="confirmedOn" type="date" required />
        </label>
        <label>
          Staff witness
          <input name="staffWitness" minLength={3} maxLength={160} required />
        </label>
        <label>
          Evidence reference
          <input name="evidenceReference" minLength={5} maxLength={500} required />
          <small>Enter the internal reference for the confirmation record.</small>
        </label>
        <label className="checkbox">
          <input name="attested" type="checkbox" value="yes" required />
          <span>I verified that the partner confirmed this exact amount and cycle in person.</span>
        </label>
        <ActionButton>Save in-person confirmation</ActionButton>
        <StateMessage state={state} />
      </form>
    </details>
  );
}

// Cycle: the recorded cycle rate is authoritative and not editable here; the
// derived amount is submitted only so a stale page is rejected. Legacy: a
// cycle settled before cycle-wide returns keeps the per-investment entry.
export type FulfillmentReturn =
  | { kind: "cycle"; actualRoiUgx: number; actualReturnBps: number }
  | { kind: "legacy" };

export function MaturityFulfillmentForm({
  instructionId,
  partnerName,
  principalUgx,
  choice,
  customBasis,
  targetCycleName,
  acceptedAmounts,
  actualReturn,
}: {
  instructionId: string;
  partnerName: string;
  principalUgx: number;
  choice: MaturityChoice;
  customBasis?: CustomMaturityBasis;
  targetCycleName?: string;
  acceptedAmounts: MaturityAmountAcceptance;
  actualReturn: FulfillmentReturn;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const restoreReviewFocus = useRef(false);
  const titleId = useId();
  const descriptionId = useId();
  const [legacyRoi, setLegacyRoi] = useState("");
  const [preview, setPreview] = useState<{
    roi: string;
    payoutUgx: number;
    reinvestUgx: number;
    payoutReference: string;
    destinationVerified: string;
    requiresPartnerConfirmation: boolean;
  } | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [state, action, pending] = useActionState(
    async (previous: typeof initialActionState, formData: FormData) => {
      const result = await fulfillMaturityInstruction(previous, formData);
      dialog.current?.close();
      setPreview(null);
      return result;
    },
    initialActionState,
  );
  const roi =
    actualReturn.kind === "cycle"
      ? String(actualReturn.actualRoiUgx)
      : amountValue(legacyRoi);
  const split =
    roi.trim() === ""
      ? null
      : safeFulfilledSplits(principalUgx, Number(roi), choice, customBasis);
  const needsPayout = split ? split.payoutUgx > 0 : choice !== "reinvest_all";
  const requiresPartnerConfirmation = requiresMaturityAmountConfirmation(
    principalUgx,
    Number(roi),
    acceptedAmounts,
  );

  useEffect(() => {
    if (preview && dialog.current && !dialog.current.open) {
      restoreReviewFocus.current = true;
      dialog.current.showModal();
      dialog.current.querySelector<HTMLButtonElement>("button")?.focus();
    } else if (!preview && !pending && restoreReviewFocus.current) {
      reviewButton.current?.focus();
      restoreReviewFocus.current = false;
    }
  }, [preview, pending]);

  function cancelReview() {
    if (pending) return;
    dialog.current?.close();
    setPreview(null);
  }

  return (
    <>
      <form
        className="form"
        method="post"
        onSubmit={(event) => {
          event.preventDefault();
          if (!event.currentTarget.reportValidity()) return;
          if (!split) {
            setPreviewError(UNAVAILABLE_MATURITY_AMOUNTS);
            return;
          }
          const data = new FormData(event.currentTarget);
          if (
            needsPayout &&
            !String(data.get("payoutReference") ?? "").trim()
          ) {
            setPreviewError(
              "Enter the external payout reference before reviewing completion.",
            );
            return;
          }
          setPreviewError("");
          setPreview({
            roi,
            ...split,
            payoutReference: String(data.get("payoutReference") ?? "").trim(),
            destinationVerified: String(data.get("destinationVerified") ?? ""),
            requiresPartnerConfirmation,
          });
        }}
      >
        <input type="hidden" name="instructionId" value={instructionId} />
        <div className="form-grid">
          {actualReturn.kind === "cycle" ? (
            <p>
              <input
                type="hidden"
                name="actualRoiUgx"
                value={actualReturn.actualRoiUgx}
              />
              Actual ROI <strong>{ugx(actualReturn.actualRoiUgx)}</strong>
              <br />
              <small className="muted">
                From the cycle&apos;s recorded actual return of{" "}
                {formatBpsPercent(actualReturn.actualReturnBps)}. It cannot be
                edited per investment.
              </small>
            </p>
          ) : (
            <label>
              Actual ROI (UGX)
              <AmountInput
                name="actualRoiUgx"
                required
                value={legacyRoi}
                onValueChange={setLegacyRoi}
                error={amountRuleError(
                  amountValue(legacyRoi),
                  { decimals: 2, places: 8, min: 0 },
                  "Enter an amount of zero or more with at most two decimal places.",
                )}
              />
              <small className="muted">
                Legacy per-investment settlement: this cycle started settling
                before cycle-wide returns. If the amount differs from the
                projection, the partner must confirm the new amounts before
                anything moves.
              </small>
            </label>
          )}
          {needsPayout && (
            <label>
              External payout reference
              <input name="payoutReference" autoComplete="off" required />
            </label>
          )}
        </div>
        {needsPayout && (
          <label className="checkbox">
            <input
              name="destinationVerified"
              type="checkbox"
              value="yes"
              required
            />
            <span>
              I have opened the revealed payout destination below and verified
              it matches the external transfer.
            </span>
          </label>
        )}
        <button
          ref={reviewButton}
          type="submit"
          className="button"
          disabled={pending}
        >
          {requiresPartnerConfirmation
            ? "Review revised amounts"
            : "Review completion"}
        </button>
        {previewError && (
          <p role="alert" className="notice">
            {previewError}
          </p>
        )}
      </form>
      {preview && (
        <dialog
          ref={dialog}
          className="maturity-confirmation-dialog"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          onKeyDown={(event) => {
            if (event.key !== "Tab") return;
            const buttons =
              event.currentTarget.querySelectorAll<HTMLButtonElement>(
                "button:not(:disabled)",
              );
            const first = buttons[0];
            const last = buttons[buttons.length - 1];
            if (!first) event.preventDefault();
            else if (event.shiftKey && document.activeElement === first) {
              event.preventDefault();
              last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
              event.preventDefault();
              first.focus();
            }
          }}
          onCancel={(event) => {
            event.preventDefault();
            cancelReview();
          }}
        >
          <form className="form" action={action}>
            <h2 id={titleId}>
              {preview.requiresPartnerConfirmation
                ? "Review revised amounts for partner"
                : "Confirm instruction completion"}
            </h2>
            <p id={descriptionId}>
              {preview.requiresPartnerConfirmation ? (
                <>
                  Send these revised amounts to <strong>{partnerName}</strong>{" "}
                  for confirmation. This will not complete the payout or
                  reinvestment.
                </>
              ) : (
                <>
                  Review the amounts for <strong>{partnerName}</strong> before
                  completing this instruction. This records completion; it does
                  not send money.
                </>
              )}
            </p>
            <dl className="maturity-confirmation-amounts">
              <div>
                <dt>Partner</dt>
                <dd>{partnerName}</dd>
              </div>
              <div>
                <dt>Payout</dt>
                <dd>{ugx(preview.payoutUgx)}</dd>
              </div>
              <div>
                <dt>Reinvestment</dt>
                <dd>{ugx(preview.reinvestUgx)}</dd>
              </div>
              {preview.reinvestUgx > 0 && (
                <div>
                  <dt>Reinvestment cycle</dt>
                  <dd>{targetCycleName ?? "Unavailable"}</dd>
                </div>
              )}
              {preview.payoutUgx > 0 && (
                <div>
                  <dt>External payout reference</dt>
                  <dd>{preview.payoutReference}</dd>
                </div>
              )}
            </dl>
            <p className="muted">
              {preview.requiresPartnerConfirmation
                ? "After the partner confirms, return here to complete the instruction."
                : "If the instruction needs resolution, completion will wait until those checks are satisfied."}
            </p>
            <input type="hidden" name="instructionId" value={instructionId} />
            <input type="hidden" name="actualRoiUgx" value={preview.roi} />
            <input
              type="hidden"
              name="payoutReference"
              value={preview.payoutReference}
            />
            <input
              type="hidden"
              name="destinationVerified"
              value={preview.destinationVerified}
            />
            <input type="hidden" name="confirmation" value="yes" />
            <input
              type="hidden"
              name="intent"
              value={
                preview.requiresPartnerConfirmation ? "propose" : "complete"
              }
            />
            <div className="maturity-confirmation-actions">
              <button
                type="button"
                className="button-secondary"
                disabled={pending}
                onClick={cancelReview}
              >
                Cancel
              </button>
              <ActionButton>
                {preview.requiresPartnerConfirmation
                  ? "Send revised amounts to partner"
                  : "Confirm completion"}
              </ActionButton>
            </div>
          </form>
        </dialog>
      )}
      <StateMessage state={state} />
    </>
  );
}

export function MaturityConfirmAmountsForm({
  instructionId,
  proposedRoiUgx,
  proposedPayoutUgx,
  proposedReinvestUgx,
}: {
  instructionId: string;
  proposedRoiUgx: number;
  proposedPayoutUgx: number;
  proposedReinvestUgx: number;
}) {
  const [state, action] = useActionState(
    confirmMaturityAmounts,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="instructionId" value={instructionId} />
      <p className="notice">
        The fund recorded an actual return of{" "}
        <strong>{ugx(proposedRoiUgx)}</strong>: payout{" "}
        <strong>{ugx(proposedPayoutUgx)}</strong> · reinvestment{" "}
        <strong>{ugx(proposedReinvestUgx)}</strong>. Confirm these amounts to
        let the admin complete your instruction.
      </p>
      <ActionButton>Confirm updated amounts</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function MaturityReopenForm({
  instructionId,
}: {
  instructionId: string;
}) {
  const [state, action] = useActionState(
    reopenMaturityInstruction,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="instructionId" value={instructionId} />
      <label>
        Resolution notes for the partner
        <textarea name="notes" minLength={10} maxLength={1000} required />
        <small className="muted">
          Reopening returns the instruction to requested so the partner can
          revise the target cycle and re-accept its agreement.
        </small>
      </label>
      <ActionButton>Reopen for partner revision</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export type StandingTermsOption = {
  id: string;
  version: string;
  title: string;
};

export function StandingTermsAcceptForm({
  agreements,
}: {
  agreements: StandingTermsOption[];
}) {
  const [state, action] = useActionState(
    acceptStandingTerms,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <fieldset>
        <legend>Review and select approved standing terms</legend>
        {agreements.map((agreement) => (
          <div key={agreement.id}>
            <label className="checkbox">
              <input
                type="radio"
                name="agreementVersionId"
                value={agreement.id}
                required
              />
              <span>
                {agreement.version} · {agreement.title}
              </span>
            </label>{" "}
            <Link
              href={`/participation-agreements/${agreement.id}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Read these terms (opens in a new tab)
            </Link>
          </div>
        ))}
      </fieldset>
      <p className="muted">
        By accepting, you authorize automatic full reinvestment of unanswered
        maturities only when the destination cycle uses the terms you select.
        Your acceptance evidence is recorded and linked to any covered rollover.
      </p>
      {agreements.length === 0 ? (
        <p className="muted">No approved standing terms are available.</p>
      ) : (
        <ActionButton>Accept standing reinvest terms</ActionButton>
      )}
      <StateMessage state={state} />
    </form>
  );
}

export function StandingTermsRevokeForm() {
  return (
    <form action={revokeStandingTerms}>
      <ActionButton danger>Revoke standing authorization</ActionButton>
    </form>
  );
}
