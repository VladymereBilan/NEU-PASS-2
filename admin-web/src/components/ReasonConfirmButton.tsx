"use client";

import { useState } from "react";

// Like ConfirmButton, but the confirmation step also collects a required
// written reason — used where the audit trail needs the "why", not just the
// "what": blocking/unblocking an account, adding or removing someone from the
// red list.
//
// Kept as an inline panel rather than a modal for the same reason
// ConfirmButton avoids window.confirm(): these buttons live inside list rows,
// and an inline panel keeps the row it belongs to visible while typing.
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
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const close = () => {
    setOpen(false);
    setReason("");
    setError("");
  };

  const handleConfirm = async () => {
    const trimmed = reason.trim();
    if (trimmed.length < 3) {
      setError("Please enter a reason (at least 3 characters).");
      return;
    }

    try {
      setSaving(true);
      setError("");
      await onConfirm(trimmed);
      close();
    } catch (exception) {
      // Stay open with the typed reason intact so it doesn't have to be
      // retyped after a server-side rejection.
      setError(exception instanceof Error ? exception.message : "Unable to complete this action.");
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <button type="button" disabled={disabled} onClick={() => setOpen(true)} className={className}>
        {label}
      </button>
    );
  }

  return (
    <div className="w-full rounded-2xl border border-emerald-500/20 bg-[#04150c]/70 p-3.5">
      <div className="text-xs font-bold uppercase tracking-[0.16em] text-gray-400">{title}</div>
      <textarea
        value={reason}
        onChange={(event) => setReason(event.target.value)}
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
          onClick={close}
          className="rounded-2xl border border-emerald-500/20 bg-white/5 px-4 py-2.5 text-sm font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-60"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
