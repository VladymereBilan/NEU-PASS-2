-- Audit log reason + details (2026-12-13).
--
-- Run this once in the Supabase SQL Editor for the connected project.
--
-- Until now audit_logs held only (action, actor_label, target_type,
-- target_id, created_at) and had exactly one writer: the
-- log_visitor_registration_change trigger on visitor_registrations. Nothing
-- in the application ever inserted an audit row, so administrative actions —
-- blocking a guard, resetting a password, creating an account, running the
-- monthly archive — left no trace at all.
--
-- Two nullable columns are added rather than one:
--
--   reason   - free text, the "why". For an admin action this is what the
--              admin typed (blocking/unblocking) or an auto-generated
--              sentence (password reset, account creation). It is a plain
--              text column, not part of details, because it is the single
--              field the Audit Logs UI always shows and always searches.
--
--   details  - jsonb, the structured "what". By convention (see
--              admin-web/src/lib/auditLog.ts):
--                targetLabel - a human-readable name for target_id, since a
--                              raw uuid is useless in the UI
--                before      - relevant field values prior to the change
--                after       - the same fields afterwards
--              Any other keys are rendered generically, so adding a new one
--              later needs no UI change.
--
-- Both are nullable on purpose: every row written before this migration has
-- neither, and the UI renders "No additional details" for those rather than
-- pretending the information was lost. No existing row is rewritten or
-- backfilled — an audit trail that edits its own history is worthless.

alter table public.audit_logs
  add column if not exists reason text,
  add column if not exists details jsonb;

comment on column public.audit_logs.reason is
  'Why this action happened: typed by an admin for block/unblock and red-list changes, auto-generated for password resets and account creation. Null for rows written before the reason column existed.';

comment on column public.audit_logs.details is
  'Structured context: { targetLabel, before, after, ... }. Null for rows written before the details column existed.';

-- RLS is deliberately untouched. audit_logs already has no client-facing
-- insert policy — only trusted server-side code writes here (the existing
-- trigger, and now admin-web Server Actions going through the service_role
-- client, which bypasses RLS). Adding columns does not change who can read
-- the table.
