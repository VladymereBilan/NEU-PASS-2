"use client";

import { useState } from "react";

// The confirmation panel that collects a required written reason — used where
// the audit trail needs the "why", not just the "what": blocking/unblocking an
// account, adding or removing someone from the red list.
//
// Kept as an inline panel rather than a modal for the same reason
// ConfirmButton avoids window.confirm(): these panels live inside list rows,
// and an inline panel keeps the row it belongs to visible while typing.
//
// Exported separately from ReasonConfirmButton below because where the panel
// may render is not always where the button is. A row whose actions sit in a
// right-hand flex cluster cannot open a full-width panel inside that cluster —
// the cluster's content width grows and squeezes the name column next to it.
// Such a row renders the trigger itself and places this panel on its own line.
export function ReasonPanel({
  title,
  confirmLabel,
  placeholder,
  onConfirm,
  onCancel,
  confirmClassName
}: {
  title: string;
  confirmLabel: string;
  placeholder: string;
  onConfirm: (reason: string) => Promise<void> | void;
  onCancel: () => void;
  confirmClassName?: string;
}) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const handleConfirm = async () => {
    const trimmed = reason.trim();
    // Said plainly, and distinctly from the too-short case below: clicking
    // Confirm with an empty box used to look like the button did nothing.
    if (!trimmed) {
      setError("A reason is required.");
      return;
    }
    if (trimmed.length < 3) {
      setError("Please enter a reason (at least 3 characters).");
      return;
    }

    try {
      setSaving(true);
      setError("");
      await onConfirm(trimmed);
      onCancel();
    } catch (exception) {
      // Stay open with the typed reason intact so it doesn't have to be
      // retyped after a server-side rejection.
      setError(exception instanceof Error ? exception.message : "Unable to complete this action.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="w-full rounded-2xl border border-emerald-500/20 bg-[#04150c]/70 p-3.5">
      <div className="text-xs font-bold uppercase tracking-[0.16em] text-gray-400">{title}</div>
      <textarea
        value={reason}
        onChange={(event) => {
          setReason(event.target.value);
          // Clear the "A reason is required." notice as soon as typing starts,
          // rather than leaving it under a box that now has text in it.
          if (error) setError("");
        }}
        placeholder={placeholder}
        rows={2}
        maxLength={500}
        autoFocus
        className="mt-2 w-full resize-y rounded-xl border border-emerald-500/20 bg-white/5 px-3 py-2 text-sm text-white outline-none placeholder:text-gray-500 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-500/20"
      />

      {error ? (
        <p className="mt-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs font-medium text-red-300">
          {error}
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleConfirm()}
          className={
            confirmClassName ??
            "rounded-2xl bg-red-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-400 disabled:cursor-not-allowed disabled:opacity-60"
          }
        >
          {saving ? "Saving..." : confirmLabel}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="rounded-2xl border border-emerald-500/20 bg-white/5 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

// Like ConfirmButton, but the confirmation step collects a required written
// reason. The panel opens in place of the button, so use this wherever the
// button's own slot is wide enough to hold it.
export function ReasonConfirmButton({
  label,
  title,
  confirmLabel,
  placeholder,
  onConfirm,
  className,
  confirmClassName,
  disabled
}: {
  label: React.ReactNode;
  title: string;
  confirmLabel: string;
  placeholder: string;
  onConfirm: (reason: string) => Promise<void> | void;
  className?: string;
  confirmClassName?: string;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);

  if (!open) {
    return (
      <button type="button" disabled={disabled} onClick={() => setOpen(true)} className={className}>
        {label}
      </button>
    );
  }

  return (
    // Keyed on nothing in particular, but remounted on each open by virtue of
    // not being rendered while closed — which is what resets the typed reason
    // and any error from a previous attempt.
    <ReasonPanel
      title={title}
      confirmLabel={confirmLabel}
      placeholder={placeholder}
      onConfirm={onConfirm}
      onCancel={() => setOpen(false)}
      confirmClassName={confirmClassName}
    />
  );
}
