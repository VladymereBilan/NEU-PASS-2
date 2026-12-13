-- ============================================================================
-- BACKUP — public.guard_login_attempt(text, text)
-- ============================================================================
-- Captured from the LIVE production project (bhqxgfjpqavbaeuwqxgw) on
-- 2026-12-13, via:
--     select pg_get_functiondef('public.guard_login_attempt'::regproc);
--
-- Saved BEFORE supabase/guard-login-network-gate-migration.sql added the
-- source-IP check at the top of the function. Running this file as-is restores
-- the pre-gate behaviour (it is a CREATE OR REPLACE) and is the rollback if the
-- gate ever locks guards out — though note the gate is also switchable off with
-- a single UPDATE, which is the first thing to try:
--
--     update public.guard_login_network_policy set enabled = false;
--
-- Grants at backup time (note EXECUTE is held by PUBLIC as well as anon; that
-- predates this work and is unchanged by the gate migration):
--     =X/postgres | postgres=X/postgres | anon=X/postgres
--     | authenticated=X/postgres | service_role=X/postgres
--
-- CRLF line endings in the original body are preserved by Postgres; they are
-- normalised to LF here, which has no effect on behaviour.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.guard_login_attempt(p_username text, p_password text)
 RETURNS TABLE(status text, locked_until timestamp with time zone)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'auth', 'extensions'
AS $function$
declare
  v_user_id uuid;
  v_encrypted text;
  v_failed_attempts integer;
  v_locked_until timestamptz;
  v_account_status text;
  v_max_attempts constant integer := 5;
  v_lockout_duration constant interval := interval '30 seconds';
begin
  select p.id, u.encrypted_password, p.failed_login_attempts, p.locked_until, p.account_status
    into v_user_id, v_encrypted, v_failed_attempts, v_locked_until, v_account_status
  from public.profiles p
  join auth.users u on u.id = p.id
  where p.account_type = 'guard'
    and p.username = lower(trim(p_username));

  if v_user_id is null then
    return query select 'invalid'::text, null::timestamptz;
    return;
  end if;

  if v_locked_until is not null and v_locked_until > now() then
    return query select 'locked'::text, v_locked_until;
    return;
  end if;

  if v_account_status = 'Blocked' then
    return query select 'blocked'::text, null::timestamptz;
    return;
  end if;

  if v_encrypted is not null and v_encrypted = crypt(p_password, v_encrypted) then
    update public.profiles set failed_login_attempts = 0, locked_until = null where id = v_user_id;
    return query select 'ok'::text, null::timestamptz;
    return;
  end if;

  v_failed_attempts := v_failed_attempts + 1;
  if v_failed_attempts >= v_max_attempts then
    v_locked_until := now() + v_lockout_duration;
    update public.profiles set failed_login_attempts = 0, locked_until = v_locked_until where id = v_user_id;
  else
    v_locked_until := null;
    update public.profiles set failed_login_attempts = v_failed_attempts where id = v_user_id;
  end if;

  return query select 'invalid'::text, v_locked_until;
end;
$function$;
