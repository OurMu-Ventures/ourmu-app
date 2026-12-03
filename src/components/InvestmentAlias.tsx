"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { Pencil } from "lucide-react";

import { renameInvestment, renameInvestmentForm } from "@/actions/investments";
import { Button } from "@/components/ui/button";

export function InvestmentAlias({
  investmentId,
  alias,
  defaultTitle,
}: {
  investmentId: string;
  alias: string | null;
  defaultTitle: string;
}) {
  const [localSave, setLocalSave] = useState<{
    from: string | null;
    to: string | null;
  } | null>(null);
  const saved = localSave && alias === localSave.from ? localSave.to : alias;
  const [draft, setDraft] = useState(alias ?? "");
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  const input = useRef<HTMLInputElement>(null);

  // Focus the field when editing starts, and again when a save ends: the
  // field is disabled while saving, which drops focus, so Escape and typing
  // would otherwise go nowhere after a failed save.
  useEffect(() => {
    if (editing && !pending) input.current?.focus();
  }, [editing, pending]);

  const cancel = () => {
    setDraft(saved ?? "");
    setError("");
    setEditing(false);
  };
  const save = (value = draft) => {
    if (pending) return;
    setError("");
    startTransition(async () => {
      try {
        const result = await renameInvestment({ investmentId, alias: value });
        if (!result.ok) {
          setError(result.message);
          return;
        }
        setLocalSave({ from: alias, to: result.alias });
        setDraft(result.alias ?? "");
        setEditing(false);
      } catch {
        setError("Could not save the name. Try again.");
      }
    });
  };

  if (!editing)
    return (
      <>
        <h3 className="investment-alias-heading">
          <button
            type="button"
            className="investment-alias-title"
            onClick={() => {
              setDraft(saved ?? "");
              setEditing(true);
            }}
            aria-label={`Rename investment ${saved || defaultTitle}`}
          >
            <span>{saved || defaultTitle}</span>
            <Pencil size={16} aria-hidden="true" />
          </button>
        </h3>
        {saved && <p className="muted">{defaultTitle}</p>}
        <noscript>
          <details className="investment-alias-editor">
            <summary>Rename investment</summary>
            <form action={renameInvestmentForm}>
              <input type="hidden" name="investmentId" value={investmentId} />
              <input
                type="text"
                name="alias"
                aria-label="Investment name"
                defaultValue={saved ?? ""}
                placeholder={defaultTitle}
                maxLength={80}
              />
              <Button type="submit">Save</Button>
            </form>
          </details>
        </noscript>
      </>
    );

  return (
    <div className="investment-alias-editor">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save();
        }}
      >
        <input
          ref={input}
          type="text"
          aria-label="Investment name"
          maxLength={80}
          value={draft}
          placeholder={defaultTitle}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            }
          }}
          disabled={pending}
        />
        <Button type="submit" disabled={pending} aria-busy={pending}>
          {pending ? "Saving…" : "Save"}
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={cancel}
          disabled={pending}
        >
          Cancel
        </Button>
      </form>
      {saved && (
        <button
          type="button"
          className="investment-alias-reset"
          onClick={() => save("")}
          disabled={pending}
        >
          Use default name
        </button>
      )}
      {error && (
        <p role="alert" className="investment-alias-error">
          {error}
        </p>
      )}
    </div>
  );
}
