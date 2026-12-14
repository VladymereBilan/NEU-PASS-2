"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { toOrIlikePattern } from "@/lib/likeEscape";

// `actor_label` is the database column name and stays as-is — it is written by
// the log_visitor_registration_change trigger, and renaming it would mean
// editing that trigger for no user-visible gain. The UI calls it "Personnel"
// everywhere instead.
//
// `reason` and `details` were added by
// supabase/audit-log-details-migration.sql and are null on every row written
// before that, which is why every read below treats them as optional.
type AuditLogRow = {
  id: string;
  action: string;
  actor_label: string;
  created_at: string;
  target_type: string | null;
  target_id: string | null;
  reason: string | null;
  details: AuditLogDetails | null;
};

type AuditLogDetails = {
  targetLabel?: unknown;
  before?: unknown;
  after?: unknown;
} & Record<string, unknown>;

const PAGE_SIZE = 25;

const SELECTED_COLUMNS =
  "id, action, actor_label, created_at, target_type, target_id, reason, details";

// Keys rendered by their own dedicated UI below, so the generic
// "everything else" list must skip them rather than repeating them.
const HANDLED_DETAIL_KEYS = new Set(["targetLabel", "before", "after"]);

function formatDetailValue(value: unknown): string {
  if (value === null || value === undefined) return "-";
  if (typeof value === "string") return value || "-";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

// Words the generic splitter below would otherwise render wrong: acronyms it
// would Title Case into "Id"/"Qr", and the joining words it would capitalise
// mid-label ("Purpose Of Visit"). Everything else still needs no entry — this
// is a correction table for two classes of word, not a translation table of
// every key.
const KEY_ACRONYMS: Record<string, string> = { id: "ID", qr: "QR" };
// Deliberately short. "in"/"at"/"on"/"to" are NOT here: "timeIn" is a real
// key, and lower-casing its second word would turn a correct "Time In" into
// "Time in" to fix a label nothing uses.
const KEY_LOWERCASE_WORDS = new Set(["of", "the", "and"]);

// "accountStatus" -> "Account Status", "idType" -> "ID Type",
// "purposeOfVisit" -> "Purpose of Visit", so before/after field names read as
// labels. The first word is always capitalised, even when it is a joining
// word, so a key like "ofRecord" can't start a label in lower case.
function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .split(" ")
    .filter(Boolean);

  return words
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (KEY_ACRONYMS[lower]) return KEY_ACRONYMS[lower];
      if (index > 0 && KEY_LOWERCASE_WORDS.has(lower)) return lower;
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(" ");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export default function AuditLogsPage() {
  const [logs, setLogs] = useState<AuditLogRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [page, setPage] = useState(0);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  useEffect(() => {
    const timeout = setTimeout(() => setDebouncedSearch(search), 350);
    return () => clearTimeout(timeout);
  }, [search]);

  useEffect(() => {
    setPage(0);
  }, [debouncedSearch]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    // Collapse on navigation: the expanded row is identified by id, and after
    // a page change that id is no longer on screen.
    setExpandedId(null);

    const supabase = createClient();
    const from = page * PAGE_SIZE;
    const to = from + PAGE_SIZE - 1;

    let query = supabase.from("audit_logs").select(SELECTED_COLUMNS, { count: "exact" });

    const trimmed = debouncedSearch.trim();
    if (trimmed) {
      const pattern = toOrIlikePattern(trimmed);
      // `reason` is searched alongside action/personnel so an admin can find
      // an entry by why it happened, which is often all they remember.
      query = query.or(
        `action.ilike.${pattern},actor_label.ilike.${pattern},reason.ilike.${pattern}`
      );
    }

    query
      .order("created_at", { ascending: false })
      .range(from, to)
      .then(({ data, count, error: fetchError }) => {
        if (cancelled) return;
        if (fetchError) {
          setError("Unable to load audit logs.");
        } else {
          setLogs((data ?? []) as unknown as AuditLogRow[]);
          setTotalCount(count ?? 0);
        }
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [debouncedSearch, page]);

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));

  return (
    <div className="rounded-3xl border border-emerald-500/20 bg-[#0a1f14]/80 p-6">
      <div className="mb-5 flex items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold text-white">Audit Logs</h2>
          <p className="text-sm text-gray-400">
            Admin actions and visitor workflow events, captured automatically. Select an entry to
            see its details.
          </p>
        </div>
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Search action, personnel or reason"
          className="w-full max-w-xs rounded-2xl border border-emerald-500/20 bg-white/5 px-4 py-3 text-white outline-none placeholder:text-gray-500 focus:border-emerald-400 focus:ring-4 focus:ring-emerald-500/20"
        />
      </div>

      <div className="space-y-3">
        {loading ? (
          <div className="py-10 text-center text-gray-400">Loading audit logs...</div>
        ) : error ? (
          <div className="py-10 text-center text-red-400">{error}</div>
        ) : logs.length === 0 ? (
          <div className="py-10 text-center text-gray-400">No matching audit log entries.</div>
        ) : (
          logs.map((log) => (
            <AuditLogEntry
              key={log.id}
              log={log}
              expanded={expandedId === log.id}
              onToggle={() => setExpandedId((current) => (current === log.id ? null : log.id))}
            />
          ))
        )}
      </div>

      {!loading && !error && logs.length > 0 ? (
        <div className="mt-5 flex flex-col gap-3 border-t border-emerald-500/15 pt-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-sm text-gray-400">
            Showing {page * PAGE_SIZE + 1}-{Math.min(totalCount, page * PAGE_SIZE + logs.length)} of{" "}
            {totalCount}
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setPage((value) => Math.max(0, value - 1))}
              disabled={page === 0}
              className="rounded-2xl border border-emerald-500/20 bg-white/5 px-4 py-2 text-sm font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Previous
            </button>
            <span className="text-sm text-gray-400">
              Page {page + 1} of {totalPages}
            </span>
            <button
              onClick={() => setPage((value) => Math.min(totalPages - 1, value + 1))}
              disabled={page + 1 >= totalPages}
              className="rounded-2xl border border-emerald-500/20 bg-white/5 px-4 py-2 text-sm font-semibold text-white hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Next
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AuditLogEntry({
  log,
  expanded,
  onToggle
}: {
  log: AuditLogRow;
  expanded: boolean;
  onToggle: () => void;
}) {
  const details = log.details ?? null;
  const targetLabel =
    typeof details?.targetLabel === "string" && details.targetLabel.trim()
      ? details.targetLabel.trim()
      : null;
  const before = asRecord(details?.before);
  const after = asRecord(details?.after);
  const extraKeys = details
    ? Object.keys(details).filter((key) => !HANDLED_DETAIL_KEYS.has(key))
    : [];

  // Rows written before the reason/details migration have none of this. Say so
  // plainly rather than rendering an empty panel that looks broken.
  const hasDetails = Boolean(
    log.reason || targetLabel || log.target_type || before || after || extraKeys.length > 0
  );

  return (
    <div className="rounded-2xl border border-emerald-500/15 bg-white/5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full items-center gap-3 px-4 py-3 text-left transition hover:bg-white/5"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          aria-hidden="true"
          className={`h-4 w-4 shrink-0 text-emerald-400 transition-transform ${
            expanded ? "rotate-90" : ""
          }`}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 6l6 6-6 6" />
        </svg>

        <div className="min-w-0 flex-1">
          <div className="font-medium text-white">{log.action}</div>
          <div className="truncate text-sm text-gray-400">
            Personnel: {log.actor_label}
            {targetLabel ? <span className="text-gray-500"> · {targetLabel}</span> : null}
          </div>
        </div>

        <div className="shrink-0 text-right text-sm text-gray-300">
          {new Date(log.created_at).toLocaleString()}
        </div>
      </button>

      {expanded ? (
        <div className="border-t border-emerald-500/15 px-4 py-3">
          {hasDetails ? (
            <dl className="space-y-2.5 text-sm">
              <DetailRow label="Reason" value={log.reason || "Not recorded"} />
              <DetailRow
                label="Target"
                value={
                  targetLabel
                    ? `${targetLabel}${log.target_type ? ` (${humanizeKey(log.target_type)})` : ""}`
                    : log.target_type
                      ? `${humanizeKey(log.target_type)}${log.target_id ? ` · ${log.target_id}` : ""}`
                      : "Not recorded"
                }
              />
              <DetailRow label="Personnel" value={log.actor_label} />
              <DetailRow label="Timestamp" value={new Date(log.created_at).toLocaleString()} />

              {before || after ? <ChangeTable before={before} after={after} /> : null}

              {extraKeys.map((key) => (
                <DetailRow
                  key={key}
                  label={humanizeKey(key)}
                  value={formatDetailValue(details?.[key])}
                />
              ))}
            </dl>
          ) : (
            <p className="text-sm text-gray-500">No additional details</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-0.5 sm:flex-row sm:gap-3">
      <dt className="w-36 shrink-0 text-xs font-semibold uppercase tracking-[0.14em] text-gray-500">
        {label}
      </dt>
      <dd className="min-w-0 break-words text-gray-300">{value}</dd>
    </div>
  );
}

// Before/after are rendered as one table keyed by the union of both sides'
// fields, so a field present on only one side still shows up (with "-" for the
// side it is missing from) instead of being silently dropped.
function ChangeTable({
  before,
  after
}: {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}) {
  const keys = Array.from(new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]));
  if (keys.length === 0) return null;

  return (
    <div className="pt-1">
      <div className="mb-2 text-xs font-semibold uppercase tracking-[0.14em] text-gray-500">
        Changes
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[320px] text-left text-sm">
          <thead>
            <tr className="text-xs uppercase tracking-[0.12em] text-gray-500">
              <th className="pb-1.5 pr-4 font-semibold">Field</th>
              <th className="pb-1.5 pr-4 font-semibold">Before</th>
              <th className="pb-1.5 font-semibold">After</th>
            </tr>
          </thead>
          <tbody>
            {keys.map((key) => (
              <tr key={key} className="border-t border-emerald-500/10">
                <td className="py-1.5 pr-4 text-gray-400">{humanizeKey(key)}</td>
                <td className="py-1.5 pr-4 text-gray-300">
                  {formatDetailValue(before?.[key])}
                </td>
                <td className="py-1.5 font-medium text-emerald-300">
                  {formatDetailValue(after?.[key])}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
