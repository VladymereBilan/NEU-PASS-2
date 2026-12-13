-- Checkout override audit (2026-12-13).
--
-- Run this once in the Supabase SQL Editor for the connected project.
-- Depends on supabase/audit-log-details-migration.sql (reason/details columns).
--
-- Context: the guard checkout screen no longer has Matched / Not Matched /
-- Manual Review buttons. Checkout now completes automatically on a
-- high-confidence AWS Rekognition match, and the only other way to complete it
-- is an explicit escalation — "Complete Without Face Verification" — which
-- requires the guard to type a reason.
--
-- That reason has to reach audit_logs, and the guard app cannot insert there:
-- audit_logs deliberately has no client-facing insert policy, so only trusted
-- server-side code (triggers, SECURITY DEFINER functions) writes to it. This
-- function is that path.
--
-- Kept separate from complete_checkout rather than added as a parameter to it.
-- Two reasons: complete_checkout is the state machine and this is bookkeeping
-- about *why* a human overrode it, and keeping them apart means the override
-- record can be added without touching a function that every checkout in the
-- system already depends on.
--
-- Consequence to be aware of: the guard app calls complete_checkout first and
-- this second, so a failure here leaves a completed checkout with no override
-- reason recorded. That is the same best-effort posture as admin-web's
-- writeAuditLog() — the checkout itself is still logged by the existing
-- log_visitor_registration_change trigger, so the event is never lost, only
-- the typed justification is.

create or replace function public.log_checkout_override(
  p_id uuid,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_reason text;
  v_actor_label text;
  v_row visitor_registrations;
begin
  -- IS DISTINCT FROM, not <>. For a caller with no profile row
  -- auth_account_type() returns NULL and `NULL <> 'guard'` evaluates to NULL,
  -- which PL/pgSQL treats as false — the exact bypass fixed across every
  -- visitor-state RPC in rpc-null-safe-role-guard-migration.sql. Same shape
  -- here, including the account_status check, so a blocked guard cannot write
  -- audit rows either.
  if auth_account_type() is distinct from 'guard'::account_type or
     (select account_status from profiles where id = auth.uid()) is distinct from 'Active' then
    raise exception 'Only an active guard can record a checkout override.';
  end if;

  v_reason := nullif(btrim(p_reason), '');
  if v_reason is null then
    raise exception 'A reason is required to complete checkout without face verification.';
  end if;

  select * into v_row from visitor_registrations where id = p_id;
  if not found then
    raise exception 'Visitor registration not found.';
  end if;

  select coalesce(nullif(btrim(username), ''), nullif(btrim(full_name), ''), 'guard')
    into v_actor_label
  from profiles
  where id = auth.uid();

  insert into audit_logs (
    action, actor_id, actor_label, target_type, target_id, reason, details
  )
  values (
    'Checkout completed without face verification',
    auth.uid(),
    coalesce(v_actor_label, 'guard'),
    'visitor_registration',
    p_id,
    v_reason,
    jsonb_build_object(
      'targetLabel', concat_ws(' · ', v_row.full_name, v_row.visitor_pass_number),
      'before', jsonb_build_object('faceCheckoutVerification', 'Not verified'),
      'after', jsonb_build_object(
        'faceCheckoutVerification',
        coalesce(v_row.face_checkout_verification_status::text, 'Manual Review')
      )
    )
  );
end;
$function$;

-- SECURITY DEFINER, so it must not be reachable by anon. Postgres grants
-- EXECUTE to PUBLIC by default — revoke that and hand it only to authenticated,
-- matching how the other visitor-state RPCs are granted.
revoke all on function public.log_checkout_override(uuid, text) from public;
revoke all on function public.log_checkout_override(uuid, text) from anon;
grant execute on function public.log_checkout_override(uuid, text) to authenticated;
