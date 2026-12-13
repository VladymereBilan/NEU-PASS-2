"use client";

import { useEffect, useMemo, useState } from "react";
import {
  addToRedList,
  listRedList,
  removeFromRedList,
  searchRedListCandidates,
  type RedListCandidate,
  type RedListEntry
} from "@/actions/redList";
import { ReasonConfirmButton } from "@/components/ReasonConfirmButton";
import { SearchIcon } from "@/components/icons";

// Red List card for the Users page (see supabase/red-list-migration.sql).
//
// An admin searches past registrations by name or ID number rather than typing
// a visitor's details by hand: enforcement matches on the ID number, so a
// typo'd number would produce an entry that silently never matches anyone.
export function RedListSection() {
  const [entries, setEntries] = useState<RedListEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const refresh = async () => {
    try {
      setLoading(true);
      setError("");
      setEntries(await listRedList());
    } catch (exception) {
      setError(exception instanceof Error ? exception.message : "Unable to load the red list.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void refresh();
  }, []);

  return (
    <section className="rounded-3xl border border-emerald-500/20 bg-[#0a1f14]/80 p-6 backdrop-blur-sm">
      <div className="mb-5 border-b border-emerald-500/10 pb-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <div className="text-xs font-semibold uppercase tracking-[0.2em] text-gray-500">
              Access Control
            </div>
            <h2 className="mt-1 text-lg font-bold text-white">Red List</h2>
          </div>
          <span className="whitespace-nowrap rounded-full border border-red-500/30 bg-red-500/10 px-3 py-1 text-xs font-semibold text-red-400">
            {loading ? "Loading..." : `${entries.length} listed`}
          </span>
        </div>
        <p className="mt-2 text-sm text-gray-400">
          Visitors barred from entry. A listed visitor cannot complete online registration, and is
          flagged for the guard on duty. Guards can read this list; visitors cannot.
        </p>
      </div>

      <AddToRedList onAdded={refresh} />

      <div className="mt-5 border-t border-emerald-500/10 pt-5">
        {error ? (
          <p className="mb-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm font-medium text-red-300">
            {error}
          </p>
        ) : null}

        <div className="space-y-3">
          {loading ? (
            <div className="py-6 text-center text-sm text-gray-400">Loading red list...</div>
          ) : entries.length === 0 ? (
            <div className="py-6 text-center text-sm text-gray-400">
              No visitors are red-listed.
            </div>
          ) : (
            entries.map((entry) => (
              <RedListRow key={entry.id} entry={entry} onChanged={refresh} />
            ))
          )}
        </div>
      </div>
    </section>
  );
}

function AddToRedList({ onAdded }: { onAdded: () => Promise<void> }) {
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [candidates, setCandidates] = useState<RedListCandidate[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [selected, setSelected] = useState<RedListCandidate | null>(null);

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedQuery(query), 350);
    return () => clearTimeout(timeout);
  }, [query]);

  useEffect(() => {
    let cancelled = false;
    const trimmed = debouncedQuery.trim();

    if (trimmed.length < 2) {
      setCandidates([]);
      setSearchError("");
      setSearching(false);
      return;
    }

    setSearching(true);
    setSearchError("");

    searchRedListCandidates(trimmed)
      .then((results) => {
        if (cancelled) return;
        setCandidates(results);
      })
      .catch((exception: unknown) => {
        if (cancelled) return;
        setSearchError(exception instanceof Error ? exception.message : "Search failed.");
      })
      .finally(() => {
        if (!cancelled) setSearching(false);
      });

    return () => {
      cancelled = true;
    };
  }, [debouncedQuery]);

  const handleAdd = async (reason: string) => {
    if (!selected) return;
    await addToRedList({
      fullName: selected.fullName,
      idType: selected.idType,
      idNumber: selected.idNumber,
      faceImagePath: selected.faceImagePath,
      reason
    });
    setSelected(null);
    setQuery("");
    setCandidates([]);
    await onAdded();
  };

  return (
    <div>
      <label className="block">
        <div className="mb-2 text-xs font-semibold uppercase tracking-[0.2em] text-gray-500">
          Find a visitor
        </div>
        <div className="relative">
          <span className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-emerald-400">
            <SearchIcon className="h-4 w-4" />
          </span>
          <input
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(null);
            }}
            placeholder="Search by name or ID number"
            className="w-full rounded-2xl border border-emerald-500/20 bg-white/5 py-3 pl-11 pr-4 text-white outline-none placeholder:text-gray-500 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-500/20"
          />
        </div>
      </label>

      {searchError ? (
        <p className="mt-3 rounded-xl border border-red-500/30 bg-red-500/10 px-3 py-2 text-sm font-medium text-red-300">
          {searchError}
        </p>
      ) : null}

      {selected ? (
        <div className="mt-3 rounded-2xl border border-red-500/25 bg-red-500/5 p-3.5">
          <div className="font-medium text-white">{selected.fullName}</div>
          <div className="mt-0.5 text-sm text-gray-400">
            {selected.idType} · {selected.idNumber}
          </div>
          {!selected.faceImagePath ? (
            <p className="mt-2 text-xs text-amber-300">
              No face photo is available for this visitor, so only the ID number will be matched.
            </p>
          ) : null}
          <div className="mt-3">
            <ReasonConfirmButton
              label="Add to Red List"
              title={`Reason for red-listing ${selected.fullName}`}
              confirmLabel="Confirm Red List"
              placeholder="e.g. Barred by OSA following the 10 Dec incident"
              onConfirm={handleAdd}
              className="rounded-2xl bg-red-500 px-4 py-2.5 text-sm font-semibold text-white hover:bg-red-400"
            />
          </div>
        </div>
      ) : searching ? (
        <p className="mt-3 text-sm text-gray-400">Searching...</p>
      ) : candidates.length > 0 ? (
        <div className="mt-3 space-y-2">
          {candidates.map((candidate) => (
            <button
              key={`${candidate.idType}-${candidate.idNumber}`}
              type="button"
              disabled={candidate.alreadyListed}
              onClick={() => setSelected(candidate)}
              className="w-full rounded-2xl border border-emerald-500/15 bg-white/5 px-3.5 py-3 text-left transition hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-white/5"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="truncate font-medium text-white">{candidate.fullName}</div>
                  <div className="truncate text-sm text-gray-400">
                    {candidate.idType} · {candidate.idNumber}
                  </div>
                </div>
                {candidate.alreadyListed ? (
                  <span className="shrink-0 rounded-full border border-red-500/30 bg-red-500/10 px-2.5 py-1 text-xs font-semibold text-red-400">
                    Listed
                  </span>
                ) : null}
              </div>
            </button>
          ))}
        </div>
      ) : debouncedQuery.trim().length >= 2 ? (
        <p className="mt-3 text-sm text-gray-400">
          No past registration matches that name or ID number.
        </p>
      ) : null}
    </div>
  );
}

function RedListRow({
  entry,
  onChanged
}: {
  entry: RedListEntry;
  onChanged: () => Promise<void>;
}) {
  const addedOn = useMemo(() => new Date(entry.createdAt).toLocaleString(), [entry.createdAt]);

  const handleRemove = async (reason: string) => {
    await removeFromRedList(entry.id, reason);
    await onChanged();
  };

  return (
    <div className="rounded-2xl border border-red-500/20 bg-red-500/5 p-3.5">
      <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
        <div className="min-w-0">
          <div className="font-medium text-white">{entry.fullName}</div>
          <div className="mt-0.5 text-sm text-gray-400">
            {entry.idType} · {entry.idNumber}
          </div>
          <p className="mt-2 text-sm text-gray-300">
            <span className="text-xs font-semibold uppercase tracking-[0.14em] text-gray-500">
              Reason{" "}
            </span>
            {entry.reason}
          </p>
          <div className="mt-1.5 text-xs text-gray-500">
            Added by {entry.addedByLabel} · {addedOn}
          </div>
        </div>

        <div className="shrink-0">
          <ReasonConfirmButton
            label="Remove"
            title={`Reason for removing ${entry.fullName}`}
            confirmLabel="Confirm Removal"
            placeholder="e.g. Cleared by OSA; ban lifted"
            onConfirm={handleRemove}
            className="rounded-2xl border border-emerald-500/20 bg-white/5 px-3.5 py-2.5 text-sm font-semibold text-white hover:bg-white/10"
            confirmClassName="rounded-2xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-[#04150c] hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
          />
        </div>
      </div>
    </div>
  );
}
