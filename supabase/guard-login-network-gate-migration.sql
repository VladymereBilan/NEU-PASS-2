-- Guard login source-IP gate (2026-12-13) — closes the item 1 follow-up.
--
-- docs/INTRANET_SETUP.md 6.3 listed this as "considered, not built" because the
-- header it depends on had never been verified against this project's live
-- database. It has now been tested; the results and the one dangerous finding
-- are in docs/REVISION_SUMMARY.md. The short version, because it dictates the
-- implementation below:
--
--   cf-connecting-ip   TRUSTWORTHY. A client that sends its own is rejected by
--                      Cloudflare with HTTP 403 (error code 1000) before the
--                      request ever reaches Postgres.
--   sb-forwarded-for   TRUSTWORTHY. A client-supplied value is stripped and
--                      replaced with the real address.
--   x-forwarded-for    PARTLY ATTACKER-CONTROLLED. A client-supplied value is
--                      PREPENDED and the real address APPENDED, so
--                      "X-Forwarded-For: 10.0.0.1" arrives as
--                      "10.0.0.1,<real ip>" and a forged chain arrives as
--                      "1.1.1.1, 2.2.2.2, 3.3.3.3,<real ip>".
--
-- That last line is the trap. The usual way to read x-forwarded-for is "take
-- the first element as the client IP" — and doing that here would have produced
-- a gate anyone outside NEU could walk through by sending one extra header with
-- an allowlisted campus address in it. client_ip() below therefore prefers
-- cf-connecting-ip, then sb-forwarded-for, and only falls back to the LAST
-- element of x-forwarded-for, never the first.
--
-- SCOPE — READ THIS BEFORE WRITING ABOUT IT
--
-- This gates public.guard_login_attempt, which the guard app calls before
-- signInWithPassword. It therefore enforces network policy for the guard
-- APPLICATION. It does NOT network-restrict Supabase Auth: someone holding
-- valid guard credentials who calls GoTrue's /token endpoint directly, skipping
-- this RPC, still obtains a session, because that endpoint is Supabase's and
-- cannot be made to consult this function. docs/INTRANET_SETUP.md 6.2 already
-- says the data layer is identity-restricted rather than network-restricted;
-- this does not change that. What it does change is that the guard app's own
-- login path can be confined to campus, which is the operational policy NEU
-- asked for. Extending client_ip() into approve_visitor / reject_visitor /
-- complete_checkout is what would make it a genuine data-layer boundary; that
-- is deliberately NOT done here, because it would also mean a guard whose shift
-- straddles a network change is refused mid-visit, and it is a decision to take
-- on purpose rather than as a side effect of a login gate.

-- ---------------------------------------------------------------------------
-- Configuration
-- ---------------------------------------------------------------------------
-- A singleton row rather than env vars: Edge Function secrets are not visible
-- to Postgres, and the guard app has no server of its own to read config in.
-- The `id` check constraint is what makes it a singleton — a second row cannot
-- be inserted, so there is never an ambiguous "which policy applies".
create table if not exists public.guard_login_network_policy (
  id boolean primary key default true,
  enabled boolean not null default false,
  allowed_ranges cidr[] not null default '{}',
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null,

  constraint guard_login_network_policy_singleton check (id)
);

insert into public.guard_login_network_policy (id) values (true)
on conflict (id) do nothing;

alter table public.guard_login_network_policy enable row level security;

-- Admins read and change it. Guards and visitors get no policy at all: a guard
-- does not need to read the rule that governs them, and telling a visitor which
-- ranges are allowed would be handing out the bypass. The gate function itself
-- is SECURITY DEFINER, so it reads the row regardless of RLS.
--
-- NOTE: this policy is widened to ('admin','superadmin') by
-- supabase/superadmin-role-migration.sql, which is what introduces that enum
-- value. It is written as 'admin' alone here so this migration stays
-- applicable on its own and in order. Guard network policy is operational
-- control over guards, which regular admins keep under the role split.
drop policy if exists "Admins manage the guard login network policy"
  on public.guard_login_network_policy;
create policy "Admins manage the guard login network policy"
  on public.guard_login_network_policy
  for all
  to authenticated
  using (public.auth_account_type() = 'admin')
  with check (public.auth_account_type() = 'admin');

comment on table public.guard_login_network_policy is
  'Singleton. Source-IP gate for guard_login_attempt. enabled=false by default: the gate ships off and is switched on deliberately. Admin-managed; invisible to guards and visitors.';

comment on column public.guard_login_network_policy.allowed_ranges is
  'CIDRs a guard may log in from. Empty while enabled = fail OPEN, so a half-finished setup cannot lock every guard out of the gate.';

-- ---------------------------------------------------------------------------
-- Resolving the caller's address
-- ---------------------------------------------------------------------------
create or replace function public.client_ip()
returns inet
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_headers jsonb;
  v_raw     text;
  v_candidate text;
begin
  -- current_setting(..., true) returns null rather than raising when the
  -- setting is absent, which is what makes this safe to call from a path that
  -- is not a PostgREST request (a psql session, pg_cron) — there it simply
  -- yields null and the caller decides what that means.
  begin
    v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
  exception when others then
    -- Malformed header JSON must not take down a login.
    return null;
  end;

  if v_headers is null then
    return null;
  end if;

  -- Preference order is a security property, not a style choice. See the file
  -- header: only the first two are proxy-controlled.
  v_candidate := coalesce(
    nullif(btrim(v_headers ->> 'cf-connecting-ip'), ''),
    nullif(btrim(v_headers ->> 'sb-forwarded-for'), '')
  );

  if v_candidate is null then
    v_raw := nullif(btrim(v_headers ->> 'x-forwarded-for'), '');
    if v_raw is null then
      return null;
    end if;

    -- LAST element, never the first. A client-supplied chain is prepended, so
    -- the real address is the one the proxy appended at the end.
    v_candidate := btrim(
      (string_to_array(v_raw, ','))[array_length(string_to_array(v_raw, ','), 1)]
    );
  end if;

  -- An IPv6 address can arrive bracketed, and any of these can arrive with a
  -- :port suffix. Strip both before casting.
  v_candidate := btrim(v_candidate, '[]');
  if v_candidate !~ ':.*:' and position(':' in v_candidate) > 0 then
    v_candidate := split_part(v_candidate, ':', 1);
  end if;

  begin
    return v_candidate::inet;
  exception when others then
    -- Unparseable. Returning null rather than raising keeps the decision with
    -- guard_login_ip_allowed(), which treats "unknown" as a refusal only when
    -- the gate is actually switched on.
    return null;
  end;
end;
$function$;

comment on function public.client_ip() is
  'The caller''s source address from the PostgREST request headers. Prefers cf-connecting-ip then sb-forwarded-for (both proxy-controlled); falls back to the LAST element of x-forwarded-for, never the first, which a client can prepend to. Null when unresolvable or when not called through PostgREST.';

create or replace function public.guard_login_ip_allowed()
returns boolean
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  v_enabled boolean;
  v_ranges  cidr[];
  v_ip      inet;
begin
  select enabled, allowed_ranges into v_enabled, v_ranges
  from guard_login_network_policy
  where id;

  -- Default off, and off if the row is somehow missing.
  if v_enabled is distinct from true then
    return true;
  end if;

  -- Enabled but nothing configured: fail OPEN. Same posture as
  -- admin-web/src/lib/ipAllowlist.ts, for the same reason — a typo or a
  -- half-finished setup must not be able to lock every guard out of a physical
  -- gate. Someone has to add ranges for the gate to start refusing anyone.
  if v_ranges is null or array_length(v_ranges, 1) is null then
    return true;
  end if;

  v_ip := client_ip();

  -- Enabled, configured, and we cannot tell where the caller is: fail CLOSED,
  -- matching the middleware's behaviour on an unknown client IP. This is the
  -- one branch that can refuse a legitimate guard, which is exactly why the
  -- two branches above exist above it.
  if v_ip is null then
    return false;
  end if;

  return exists (
    select 1 from unnest(v_ranges) as r(range) where v_ip <<= r.range
  );
end;
$function$;

comment on function public.guard_login_ip_allowed() is
  'Whether guard_login_attempt should accept a login from the caller''s address. Off by default; fails open when enabled with no ranges configured; fails closed on an unresolvable address.';

-- SECURITY DEFINER helpers: revoke the default PUBLIC execute. Neither is
-- something a client should be able to call to discover its own resolved
-- address or probe the configured ranges.
revoke all on function public.client_ip() from public;
revoke all on function public.client_ip() from anon;
revoke all on function public.client_ip() from authenticated;
revoke all on function public.guard_login_ip_allowed() from public;
revoke all on function public.guard_login_ip_allowed() from anon;
revoke all on function public.guard_login_ip_allowed() from authenticated;

-- ---------------------------------------------------------------------------
-- The gate itself
-- ---------------------------------------------------------------------------
-- Body below is the backed-up original (supabase/backup/guard_login_attempt.before.sql)
-- with exactly one addition: the network check, placed FIRST. Placement matters
-- for two reasons — a refused-by-network attempt must not touch the lockout
-- counters (otherwise an off-network guard retrying three times locks the
-- account for an on-campus colleague), and it must not reveal whether the
-- username exists.
--
-- The new status value is 'network'. app/guard-login.tsx handles it explicitly;
-- without that it would have fallen through to the generic
-- "Invalid guard username or password", telling a guard standing on campus with
-- correct credentials the wrong thing entirely.
create or replace function public.guard_login_attempt(p_username text, p_password text)
returns table(status text, locked_until timestamp with time zone)
language plpgsql
security definer
set search_path to 'public', 'auth', 'extensions'
as $function$
declare
  v_user_id uuid;
  v_encrypted text;
  v_failed_attempts integer;
  v_locked_until timestamptz;
  v_account_status text;
  v_max_attempts constant integer := 5;
  v_lockout_duration constant interval := interval '30 seconds';
begin
  if not public.guard_login_ip_allowed() then
    return query select 'network'::text, null::timestamptz;
    return;
  end if;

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

-- ---------------------------------------------------------------------------
-- Turning it on (NOT done by this migration — the gate ships off)
-- ---------------------------------------------------------------------------
--   update public.guard_login_network_policy
--   set enabled = true,
--       allowed_ranges = '{203.0.113.0/24}'::cidr[],   -- NEU's real egress ranges
--       updated_at = now()
--   where id;
--
-- Verify BEFORE switching on, from a device on the network that should be
-- allowed, that public.client_ip() resolves to the address you expect. The
-- block page in admin-web prints the viewer's IP, which is one way to find it.
-- To switch off again:  update public.guard_login_network_policy set enabled = false;
