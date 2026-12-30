"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import Link from "next/link";

import {
  createAgreementVersion,
  createCycle,
  acceptPartnerImport,
  claimLegacyPartner,
  saveBankInstructions,
  saveMaturityEmailSettings,
  updateCycle,
} from "@/actions/admin";
import { submitApplication } from "@/actions/applications";
import { requestMagicLink, signInTestAccount } from "@/actions/auth";
import {
  activateInvestment,
  expireInvestment,
  requestInvestment,
} from "@/actions/investments";
import {
  addAccountEmail,
  confirmPrimaryEmailChange,
  promoteAdditionalEmail,
  removeAccountEmail,
  requestAccountClosure,
  requestPrimaryEmailChange,
  resendAccountEmailVerification,
  saveNextOfKin,
} from "@/actions/profile";
import { ActionButton } from "@/components/ActionButton";
import { AmountInput } from "@/components/AmountInput";
import { StateMessage } from "@/components/StateMessage";
import { Button } from "@/components/ui/button";
import { DEFAULT_INVESTMENT_LIMIT_UGX } from "@/lib/investment-limits";
import { date, dateTime, ugx, ugxWhole } from "@/lib/format";
import {
  AGREEMENT_TEMPLATE,
  AGREEMENT_TITLE,
  LEGAL_CONTENT_VERSION,
} from "@/content/legal";
import {
  amountPrincipal,
  amountRuleError,
  amountValue,
  groupAmount,
} from "@/lib/amount-input";
import {
  INVESTMENT_AMOUNT_PATTERN,
  MIN_INVESTMENT_UGX,
  initialActionState,
} from "@/lib/validation";

export function MagicLinkForm({
  next,
  submitLabel = "Email me a secure link",
}: {
  next?: string;
  submitLabel?: string;
}) {
  const [state, action] = useActionState(requestMagicLink, initialActionState);
  return (
    <form className="form" action={action}>
      {typeof next === "string" && next.length > 0 && (
        <input type="hidden" name="next" value={next} />
      )}
      <label>
        Email address
        <input name="email" type="email" autoComplete="email" required />
      </label>
      <ActionButton>{submitLabel}</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function TestAccountLoginForm({ next }: { next?: string }) {
  const [state, action] = useActionState(signInTestAccount, initialActionState);
  return (
    <form className="form" action={action}>
      {typeof next === "string" && next.length > 0 && (
        <input type="hidden" name="next" value={next} />
      )}
      <label>
        Test account email
        <input name="email" type="email" autoComplete="username" required />
      </label>
      <label>
        Password
        <input
          name="password"
          type="password"
          autoComplete="current-password"
          minLength={12}
          required
        />
      </label>
      <ActionButton>Sign in to test account</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function ApplicationForm({
  token,
  email,
  privacyVersion,
}: {
  token: string;
  email: string;
  privacyVersion: string;
}) {
  const [state, action] = useActionState(
    submitApplication.bind(null, token),
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <div className="form-grid">
        <label>
          Legal name
          <input name="legalName" autoComplete="name" required />
        </label>
        <label>
          Email
          <input name="email" type="email" value={email} readOnly />
        </label>
        <label>
          Phone
          <input name="phone" type="tel" autoComplete="tel" required />
        </label>
        <label>
          Date of birth
          <input name="dateOfBirth" type="date" autoComplete="bday" required />
        </label>
        <label>
          National Identification Number
          <input name="nin" autoComplete="off" required />
          <small className="muted">
            Encrypted before storage; normally displayed only as a mask.
          </small>
        </label>
        <label>
          District
          <input name="district" required />
        </label>
        <label>
          Country
          <input name="country" defaultValue="Uganda" required />
        </label>
        <label>
          Residential address
          <textarea name="address" autoComplete="street-address" required />
        </label>
      </div>
      <label className="checkbox">
        <input name="consent" type="checkbox" value="yes" required />
        <span>
          I consent to processing under privacy policy version {privacyVersion}.
        </span>
      </label>
      <ActionButton>Submit private application</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function NextOfKinForm({
  current,
}: {
  current?: Record<string, string | null>;
}) {
  const [state, action] = useActionState(saveNextOfKin, initialActionState);
  return (
    <form className="form" action={action}>
      <div className="form-grid">
        <label>
          Legal name
          <input
            name="legalName"
            defaultValue={current?.legal_name ?? ""}
            required
          />
        </label>
        <label>
          Relationship
          <input
            name="relationship"
            defaultValue={current?.relationship ?? ""}
            required
          />
        </label>
        <label>
          Phone
          <input
            name="phone"
            type="tel"
            defaultValue={current?.phone ?? ""}
            required
          />
        </label>
        <label>
          Email (optional)
          <input
            name="email"
            type="email"
            defaultValue={current?.email ?? ""}
          />
        </label>
      </div>
      <label>
        Address
        <textarea
          name="address"
          defaultValue={current?.address ?? ""}
          required
        />
      </label>
      <ActionButton>Save beneficiary contact</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

type AccountEmail = {
  id: string;
  email: string;
  is_primary: boolean;
  verified_at: string | null;
};

export type PrimaryEmailChangePending = {
  newEmail: string;
  mode: "new_address" | "promote_alias";
  expiresAt: string | null;
};

export function AccountEmailsPanel({
  emails,
  pendingChange,
}: {
  emails: AccountEmail[];
  pendingChange?: PrimaryEmailChangePending | null;
}) {
  const [addState, addAction] = useActionState(
    addAccountEmail,
    initialActionState,
  );
  const [resendState, resendAction] = useActionState(
    resendAccountEmailVerification,
    initialActionState,
  );
  const [removeState, removeAction] = useActionState(
    removeAccountEmail,
    initialActionState,
  );
  const [promoteState, promoteAction] = useActionState(
    promoteAdditionalEmail,
    initialActionState,
  );
  const [changeRequestState, changeRequestAction] = useActionState(
    requestPrimaryEmailChange,
    initialActionState,
  );
  const aliasCount = emails.filter((item) => !item.is_primary).length;
  return (
    <div>
      <div className="table-wrap">
        <table className="nowrap-table">
          <thead>
            <tr>
              <th>Email</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {emails.map((item) => (
              <tr key={item.id}>
                <td>{item.email}</td>
                <td>
                  {item.is_primary
                    ? "Primary"
                    : item.verified_at
                      ? "Verified"
                      : "Pending"}
                </td>
                <td>
                  {!item.is_primary && (
                    <div
                      style={{
                        display: "flex",
                        gap: "0.5rem",
                        flexWrap: "wrap",
                      }}
                    >
                      {!item.verified_at && (
                        <form action={resendAction}>
                          <input type="hidden" name="emailId" value={item.id} />
                          <ActionButton>Resend verification</ActionButton>
                          <small className="muted" style={{ display: "block" }}>
                            Sends a new link valid for one hour.
                          </small>
                        </form>
                      )}
                      {item.verified_at && (
                        <form action={promoteAction}>
                          <input type="hidden" name="emailId" value={item.id} />
                          <ActionButton>Make primary</ActionButton>
                          <small className="muted" style={{ display: "block" }}>
                            Swaps immediately. Your current primary stays as a
                            verified contact.
                          </small>
                        </form>
                      )}
                      <form action={removeAction}>
                        <input type="hidden" name="emailId" value={item.id} />
                        <ActionButton danger>Remove</ActionButton>
                      </form>
                    </div>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <StateMessage state={resendState.message ? resendState : removeState} />
      <StateMessage
        state={promoteState.message ? promoteState : initialActionState}
      />
      {pendingChange ? (
        <p className="notice" style={{ marginTop: "1rem" }}>
          A change to <strong>{pendingChange.newEmail}</strong> is pending.
          Check that mailbox for the confirmation link
          {pendingChange.expiresAt
            ? ` (expires ${dateTime(pendingChange.expiresAt)})`
            : ""}
          . Nothing changes until you open it and confirm.
        </p>
      ) : (
        <form
          className="form"
          action={changeRequestAction}
          style={{ marginTop: "1rem" }}
        >
          <label>
            Change primary email
            <input name="email" type="email" autoComplete="email" required />
          </label>
          <small className="muted">
            The new address must be confirmed from its own mailbox within 24
            hours. It replaces your current primary.
          </small>
          <ActionButton>Send confirmation link</ActionButton>
          <StateMessage state={changeRequestState} />
        </form>
      )}
      {aliasCount < 2 && (
        <form className="form" action={addAction} style={{ marginTop: "1rem" }}>
          <label>
            Additional email
            <input name="email" type="email" autoComplete="email" required />
          </label>
          <ActionButton>Add and verify email</ActionButton>
          <StateMessage state={addState} />
        </form>
      )}
      <p className="muted">
        For security, changes require a sign-in issued within the last 10
        minutes. You may add up to two additional emails.
      </p>
    </div>
  );
}

export function ConfirmPrimaryEmailForm({
  token,
  newEmail,
  currentEmail,
}: {
  token: string;
  newEmail: string;
  currentEmail: string;
}) {
  const [state, action] = useActionState(
    confirmPrimaryEmailChange,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="token" value={token} />
      <p>
        Make <strong>{newEmail}</strong> your primary email, replacing{" "}
        <strong>{currentEmail}</strong>? Sign-in links and account notifications
        will arrive at the new address.
      </p>
      <ActionButton>Confirm change</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function InvestmentRequestForm({
  accountId,
  accountName,
  limitUgx = DEFAULT_INVESTMENT_LIMIT_UGX,
  cycleId,
  agreementId,
  agreementTitle,
}: {
  cycleId: string;
  agreementId: string;
  agreementTitle: string;
  limitUgx?: number;
  accountId?: string;
  accountName?: string;
}) {
  const [state, action] = useActionState(requestInvestment, initialActionState);
  const [amount, setAmount] = useState("");
  const [amountTouched, setAmountTouched] = useState(false);
  // Controlled fields survive the automatic form reset, so clear the amount
  // after a successful reservation to avoid reserving the same amount twice.
  const [handledState, setHandledState] = useState(state);
  if (state !== handledState) {
    setHandledState(state);
    if (state.ok) {
      setAmount("");
      setAmountTouched(false);
    }
  }
  const amountHintId = useId();
  const amountErrorId = useId();
  const principal = amountPrincipal(amount);
  const amountError = !principal
    ? ""
    : !INVESTMENT_AMOUNT_PATTERN.test(principal)
      ? "Enter a whole number of shillings."
      : Number(principal) < MIN_INVESTMENT_UGX || Number(principal) > limitUgx
        ? `Enter an amount between ${ugxWhole(MIN_INVESTMENT_UGX)} and ${ugxWhole(limitUgx)}.`
        : "";
  const showAmountError = amountTouched && Boolean(amountError);
  const agreementAcceptance = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (agreementAcceptance.current)
      agreementAcceptance.current.checked = false;
  }, [cycleId, agreementId, accountId]);
  return (
    <form className="form" action={action}>
      <input type="hidden" name="accountId" value={accountId ?? ""} />
      {accountName && <p>Investment account: <strong>{accountName}</strong></p>}
      <input type="hidden" name="cycleId" value={cycleId} />
      <input type="hidden" name="agreementVersionId" value={agreementId} />
      <input type="hidden" name="principalUgx" value={principal} />
      <label>
        Investment amount (UGX)
        <AmountInput
          inputMode="numeric"
          value={amount}
          onValueChange={setAmount}
          error={amountError}
          aria-invalid={showAmountError || undefined}
          aria-describedby={
            showAmountError ? `${amountHintId} ${amountErrorId}` : amountHintId
          }
          onBlur={() => setAmountTouched(true)}
          onInvalid={() => setAmountTouched(true)}
          required
        />
        {showAmountError && (
          <small id={amountErrorId} className="field-error">
            {amountError}
          </small>
        )}
        <small id={amountHintId} className="muted">
          Minimum {ugxWhole(MIN_INVESTMENT_UGX)}; maximum {ugxWhole(limitUgx)} per cycle. Fractional
          units are calculated automatically.
        </small>
      </label>
      <div aria-live="polite">
        {principal && !amountError && (
          <p className="muted">
            Amount to reserve <strong>{ugx(principal)}</strong>
          </p>
        )}
      </div>
      <p className="muted">
        Your reservation stays pending until an administrator activates or
        expires it, or you cancel it. Transfer the exact amount shown on your
        reservation.
      </p>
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
            aria-label={`${agreementTitle} (opens in a new tab)`}
            className="agreement-acceptance-link"
            href={`/participation-agreements/${agreementId}?cycle=${cycleId}`}
            target="_blank"
            rel="noreferrer"
          >
            <span>{agreementTitle}</span>
            <ExternalLink aria-hidden="true" size={15} strokeWidth={2.5} />
          </Link>
          . This records a legally significant acceptance receipt.
        </span>
      </label>
      <ActionButton>Reserve investment</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function ActivationForm({
  investmentId,
  expectedAmount,
  reservedOn,
}: {
  investmentId: string;
  expectedAmount: number;
  /** The reservation's Uganda calendar date, YYYY-MM-DD. */
  reservedOn: string;
}) {
  const [state, action] = useActionState(
    activateInvestment,
    initialActionState,
  );
  const [values, setValues] = useState({
    bankReference: "",
    receivedAmountUgx: groupAmount(String(expectedAmount)),
    receivedDate: "",
    paidBeforeReason: "",
    confirmation: "",
  });
  const changeValue = (name: keyof typeof values, value: string) =>
    setValues((previous) => ({ ...previous, [name]: value }));
  const paidBefore =
    values.receivedDate !== "" && values.receivedDate < reservedOn;
  return (
    <form className="form" action={action}>
      <input type="hidden" name="investmentId" value={investmentId} />
      <label>
        Bank reference
        <input
          name="bankReference"
          autoComplete="off"
          value={values.bankReference}
          onChange={(event) => changeValue("bankReference", event.target.value)}
          required
        />
      </label>
      <label>
        Exact amount received (UGX)
        <AmountInput
          name="receivedAmountUgx"
          value={values.receivedAmountUgx}
          onValueChange={(value) => changeValue("receivedAmountUgx", value)}
          error={amountRuleError(
            amountValue(values.receivedAmountUgx),
            { decimals: 8, min: 0, aboveMin: true },
            "Enter an amount above zero with at most eight decimal places.",
          )}
          required
        />
      </label>
      <label>
        Payment received date (Uganda)
        <input
          name="receivedDate"
          type="date"
          value={values.receivedDate}
          onChange={(event) => changeValue("receivedDate", event.target.value)}
          required
        />
        <small className="muted">
          Use the date the payment was received, as shown on the payment record,
          using Uganda’s calendar date. No time entry is needed.
        </small>
      </label>
      {paidBefore && (
        <label>
          Why the payment came before the reservation
          <textarea
            name="paidBeforeReason"
            minLength={10}
            maxLength={500}
            value={values.paidBeforeReason}
            onChange={(event) =>
              changeValue("paidBeforeReason", event.target.value)
            }
            required
          />
          <small className="muted">
            This payment is dated before the partner reserved on{" "}
            {date(reservedOn)}. Keep the real payment date and say how you know
            it belongs to this reservation. The reason is kept in the audit
            log.
          </small>
        </label>
      )}
      <label>
        Type ACTIVATE
        <input
          name="confirmation"
          autoComplete="off"
          value={values.confirmation}
          onChange={(event) => changeValue("confirmation", event.target.value)}
          required
        />
      </label>
      <ActionButton>Activate investment</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function ExpireReservationForm({
  investmentId,
}: {
  investmentId: string;
}) {
  const [state, action] = useActionState(expireInvestment, initialActionState);
  return (
    <form className="form" action={action}>
      <input type="hidden" name="investmentId" value={investmentId} />
      <p className="muted">
        Expiring this reservation releases its reserved capacity and prevents
        activation.
      </p>
      <label>
        Type EXPIRE
        <input name="confirmation" autoComplete="off" required />
      </label>
      <ActionButton>Expire reservation</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function ImportAcceptanceForm({ batchId }: { batchId: string }) {
  const [state, action] = useActionState(
    acceptPartnerImport,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="batchId" value={batchId} />
      <label>
        Type ACCEPT IMPORT
        <input name="confirmation" autoComplete="off" required />
      </label>
      <ActionButton>Accept reconciled import</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function LegacyClaimForm({ partnerId }: { partnerId: string }) {
  const [state, action] = useActionState(
    claimLegacyPartner,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <input type="hidden" name="partnerId" value={partnerId} />
      <label>
        Verified email
        <input name="email" type="email" required />
      </label>
      <label>
        Phone (optional)
        <input name="phone" type="tel" />
      </label>
      <label>
        Type LINK PARTNER
        <input name="confirmation" autoComplete="off" required />
      </label>
      <ActionButton>Link login without emailing</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function ClosureForm() {
  const [state, action] = useActionState(
    requestAccountClosure,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <label>
        Reason (optional)
        <textarea name="reason" maxLength={1000} />
      </label>
      <p className="notice">
        Submitting disables portal access immediately. Financial and agreement
        records remain retained as legally required.
      </p>
      <ActionButton danger>Disable access and request closure</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function AgreementVersionForm() {
  const [state, action] = useActionState(
    createAgreementVersion,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <label>
        Version
        <input name="version" defaultValue={LEGAL_CONTENT_VERSION} required />
      </label>
      <label>
        Agreement title
        <input name="title" defaultValue={AGREEMENT_TITLE} required />
      </label>
      <label>
        Approved template
        <textarea
          name="template"
          minLength={500}
          defaultValue={AGREEMENT_TEMPLATE}
          rows={24}
          required
        />
      </label>
      <label className="checkbox">
        <input name="legalConfirmation" type="checkbox" value="yes" required />
        <span>
          I confirm legal counsel approved this exact text for publication.
        </span>
      </label>
      <ActionButton>Publish immutable version</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

const capacityError = (capacity: string) =>
  amountRuleError(
    amountValue(capacity),
    { decimals: 2, min: 125_000 },
    `Enter a capacity of at least ${ugx(125_000)} with at most two decimal places.`,
  );

export function CycleForm() {
  const [state, action] = useActionState(createCycle, initialActionState);
  const [capacity, setCapacity] = useState("");
  // Controlled fields survive the automatic form reset, so clear capacity
  // with the rest of the form after a cycle is created.
  const [handledState, setHandledState] = useState(state);
  if (state !== handledState) {
    setHandledState(state);
    if (state.ok) setCapacity("");
  }
  return (
    <form className="form" action={action}>
      <label>
        Name
        <input name="name" required />
      </label>
      <div className="form-grid">
        <label>
          Projected return
          <select name="projectedReturnBps" defaultValue={"3000"}>
            <option value="2500">25%</option>
            <option value="3000">30%</option>
          </select>
        </label>
        <label>
          Opens on (Kampala)
          <input name="opensAt" type="date" required />
        </label>
        <label>
          Closes on (Kampala)
          <input name="closesAt" type="date" required />
        </label>
        <label>
          Maturity date
          <input name="maturityDate" type="date" required />
          <small className="muted">
            Choose the last day of the month. Payout follows on the 15th of the
            next month.
          </small>
        </label>
        <label>
          Capacity (UGX)
          <AmountInput
            name="capacityUgx"
            value={capacity}
            onValueChange={setCapacity}
            error={capacityError(capacity)}
            required
          />
        </label>
      </div>
      <ActionButton>Create draft cycle</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function CycleEditForm({
  cycle,
}: {
  cycle: {
    id: string;
    name: string;
    opens_at: string;
    closes_at: string;
    maturity_date: string;
    capacity_ugx: number | string | null;
    projected_return_bps: number;
  };
}) {
  const [state, action] = useActionState(updateCycle, initialActionState);
  const [capacity, setCapacity] = useState(
    groupAmount(String(cycle.capacity_ugx ?? "")),
  );
  const local = (value: string) =>
    new Intl.DateTimeFormat("sv-SE", {
      timeZone: "Africa/Kampala",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(value));
  return (
    <form className="form" action={action}>
      <input type="hidden" name="cycleId" value={cycle.id} />
      <label>
        Name
        <input name="name" defaultValue={cycle.name} required />
      </label>
      <div className="form-grid">
        <label>
          Projected return
          <select name="projectedReturnBps" defaultValue={String(cycle.projected_return_bps)}>
            <option value="2500">25%</option>
            <option value="3000">30%</option>
          </select>
        </label>
        <label>
          Opens on (Kampala)
          <input
            name="opensAt"
            type="date"
            defaultValue={local(cycle.opens_at)}
            required
          />
        </label>
        <label>
          Closes on (Kampala)
          <input
            name="closesAt"
            type="date"
            defaultValue={local(cycle.closes_at)}
            required
          />
        </label>
        <label>
          Maturity date
          <input
            name="maturityDate"
            type="date"
            defaultValue={cycle.maturity_date}
            required
          />
          <small className="muted">
            Choose the last day of the month. Payout follows on the 15th of the
            next month.
          </small>
        </label>
        <label>
          Capacity (UGX)
          <AmountInput
            name="capacityUgx"
            value={capacity}
            onValueChange={setCapacity}
            error={capacityError(capacity)}
            required
          />
        </label>
      </div>
      <ActionButton>Save draft</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function BankInstructionsForm() {
  const [state, action] = useActionState(
    saveBankInstructions,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <div className="form-grid">
        <label>
          Bank name
          <input name="bankName" required />
        </label>
        <label>
          Account name
          <input name="accountName" required />
        </label>
        <label>
          Account number
          <input name="accountNumber" required />
        </label>
        <label>
          Branch
          <input name="branch" />
        </label>
        <label>
          SWIFT code
          <input name="swiftCode" />
        </label>
      </div>
      <label>
        Transfer instructions
        <textarea name="instructions" required />
      </label>
      <ActionButton>Activate these instructions</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function MaturityEmailContactsForm({
  contacts,
  enabled,
}: {
  contacts: string[];
  enabled: boolean;
}) {
  const [state, action] = useActionState(
    saveMaturityEmailSettings,
    initialActionState,
  );
  return (
    <form className="form" action={action}>
      <label>
        Team email addresses (one per line)
        <textarea name="contacts" defaultValue={contacts.join("\n")} rows={4} />
      </label>
      <label className="checkbox">
        <input name="enabled" type="checkbox" defaultChecked={enabled} /> Enable
        maturity email copies and team replies
      </label>
      <p>
        These contacts are copied on maturity notices and action-needed emails
        only. They receive investment details and are visible to recipients. A
        normal reply to any maturity email reaches every listed address.
      </p>
      <ActionButton>Save maturity email contacts</ActionButton>
      <StateMessage state={state} />
    </form>
  );
}

export function Tabs({
  labels,
  children,
}: {
  labels: string[];
  children: React.ReactNode[];
}) {
  const [active, setActive] = useState(0);
  return (
    <div>
      <div className="hero-actions" role="tablist">
        {labels.map((label, index) => (
          <Button
            variant={active === index ? "default" : "secondary"}
            type="button"
            role="tab"
            aria-selected={active === index}
            onClick={() => setActive(index)}
            key={label}
          >
            {label}
          </Button>
        ))}
      </div>
      <div role="tabpanel" className="card" style={{ marginTop: "1rem" }}>
        {children[active]}
      </div>
    </div>
  );
}
