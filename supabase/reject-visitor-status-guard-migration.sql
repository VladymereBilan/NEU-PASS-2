-- reject_visitor hardening + overload cleanup (2026-12-13).
--
-- Found while reading the live RPC definitions for the audit trigger
-- enrichment. Companion to supabase/rpc-null-safe-role-guard-migration.sql,
-- which fixed the NULL-comparison bypass across these same functions; this one
-- fixes a missing check and removes two dead functions that carried it.
--
-- THE BUG
--
-- public.reject_visitor(uuid, text) -- the overload the guard app actually
-- calls -- checked auth_account_type() but NOT profiles.account_status. So a
-- guard whose account had been BLOCKED from the admin console could still
-- reject visitor registrations. approve_visitor, complete_checkout and
-- log_checkout_override all check both, which is what made this stand out:
-- blocking a guard stopped them approving but not rejecting.
--
-- Blocking is the only lever admin-web has over a guard account, so a hole in
-- it is a real one, not a theoretical one.
--
-- THE DEAD FUNCTIONS
--
-- Three functions existed to reject a registration:
--
--   reject_visitor(uuid)                  -- had both checks, but set neither
--                                            rejection_reason nor qr_status
--   reject_visitor(uuid, text)            -- the one in use; missing the
--                                            account_status check
--   reject_visitor_with_reason(uuid, text)-- near-duplicate of the above, also
--                                            missing the account_status check
--
-- Only the two-argument reject_visitor is called:
-- src/repositories/VisitorRepository.ts passes p_id + p_rejection_reason,
-- which binds to it. A repo-wide grep over both npm projects (and the Edge
-- Functions) finds no caller of the other two. Both are SECURITY DEFINER with
-- EXECUTE held by `authenticated`, so leaving an unused, less-guarded path to
-- the same write serves nothing -- they are dropped rather than fixed.
--
-- Dropping is safe for stored data: these functions write no state of their
-- own, and every row they ever wrote is unaffected.
--
-- AUDITED AND LEFT ALONE
--
--   approve_visitor(uuid)                 -- role + status: OK
--   complete_checkout(uuid, enum)         -- role + status: OK
--   log_checkout_override(uuid, text)     -- role + status: OK
--   request_checkout(uuid)                -- no role check by design: the
--                                            UPDATE is constrained to
--                                            visitor_user_id = auth.uid(), so a
--                                            caller can only move their own
--                                            row. Unused (see CLAUDE.md) but
--                                            not a bypass. Left as-is.
--   expire_stale_pending_registrations()  -- no role check, but EXECUTE is held
--                                            only by postgres and service_role,
--                                            never authenticated/anon, so
--                                            pg_cron is its only caller.

-- --------------------------------------------------------------------------
-- 1. Remove the two unused paths
-- --------------------------------------------------------------------------
-- Signatures are given in full: reject_visitor is overloaded and an unqualified
-- drop would be ambiguous.
drop function if exists public.reject_visitor(uuid);
drop function if exists public.reject_visitor_with_reason(uuid, text);

-- --------------------------------------------------------------------------
-- 2. Add the missing account_status check to the overload in use
-- --------------------------------------------------------------------------
-- Body is otherwise unchanged from the live definition. The guard clause is
-- written to match approve_visitor/complete_checkout exactly -- IS DISTINCT
-- FROM on both halves, so a caller with no profile row (where
-- auth_account_type() and the status subquery both return NULL) is refused
-- rather than slipping through on a NULL comparison.
create or replace function public.reject_visitor(p_id uuid, p_rejection_reason text)
returns visitor_registrations
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  rejected public.visitor_registrations;
begin
  if public.auth_account_type() is distinct from 'guard'::account_type or
     (select account_status from profiles where id = auth.uid()) is distinct from 'Active' then
    raise exception 'Only an active guard can reject a visitor.';
  end if;

  update public.visitor_registrations
  set
    registration_status = 'Rejected',
    rejection_reason = nullif(trim(p_rejection_reason), ''),
    qr_status = 'Inactive'
  where id = p_id
    and registration_status = 'Pending'
  returning * into rejected;

  if rejected.id is null then
    raise exception 'Pending visitor registration not found';
  end if;

  return rejected;
end;
$function$;

-- Re-assert the grants. CREATE OR REPLACE preserves them, but the DROPs above
-- removed two sibling functions and these are cheap to state explicitly.
revoke all on function public.reject_visitor(uuid, text) from public;
revoke all on function public.reject_visitor(uuid, text) from anon;
grant execute on function public.reject_visitor(uuid, text) to authenticated;
