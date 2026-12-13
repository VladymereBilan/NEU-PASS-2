-- Superadmin role split (2026-12-13) — implements section 5 of
-- docs/ROLES_AND_PERMISSIONS.md, approved December 2026.
--
-- RUN supabase/superadmin-enum-value-migration.sql FIRST, as its own statement.
-- Postgres cannot use an enum value in the same transaction that adds it, so
-- 'superadmin' has to be committed before anything here can reference it.
--
-- THE SPLIT
--
-- An administrator runs the gate: guards, visitors, the red list, reports, the
-- audit log. A superadmin decides who the administrators are. An administrator
-- can no longer create a second administrator, block one, reset one's password,
-- or even see the admin roster.
--
-- WHERE EACH HALF IS ACTUALLY ENFORCED — this matters and is easy to overclaim
--
-- Account management in admin-web runs through the service_role client, which
-- BYPASSES RLS entirely. So RLS cannot gate every half of this split, and
-- saying it does would be false. The division is:
--
--   Admin roster visibility     ENFORCED IN THE DATABASE. profiles_select is
--                               narrowed below so a plain admin cannot read
--                               admin/superadmin rows at all, even by calling
--                               PostgREST directly with their own session.
--                               listAdminAccounts() uses the caller's session
--                               (not service_role), so this bites for real.
--
--   Admin block / unblock       ENFORCED IN THE DATABASE, via the
--                               set_admin_account_status() RPC below. The
--                               Server Action calls it with the CALLER's
--                               session, so the database authorises and
--                               performs the write itself.
--
--   Create admin account        SERVER LAYER ONLY. Needs the Supabase Auth
--   Reset an admin's password   Admin API (createUser / updateUserById), which
--                               cannot be called from SQL at any privilege
--                               level. requireSuperadmin() in the Server Action
--                               is the only enforcement point that exists, and
--                               that is a property of the platform, not an
--                               oversight here.
--
-- WIDENED vs NARROWED
--
-- Four policies are WIDENED to ('admin','superadmin') so a superadmin keeps
-- admin-level access to everything an admin can see. One is NARROWED. Nothing
-- becomes superadmin-only at the RLS layer, because the superadmin-only
-- functions are the service_role ones described above.
--
-- The existing `(select auth_account_type())` wrapping is preserved on the
-- policies that had it: that form is what keeps the helper from being
-- re-evaluated per row (the auth_rls_initplan advisor), and dropping it would
-- trade a security fix for a performance regression.

-- --------------------------------------------------------------------------
-- 1. Promote the existing break-glass account
-- --------------------------------------------------------------------------
-- Matched on username because that is what identified it before the role
-- existed (isSuperuserUsername() in admin-web/src/lib/syntheticAuth.ts). After
-- this, the ROLE is the authorization fact and that helper is retired as an
-- authorization concept — it survives only to name the account when seeding.
update public.profiles
set account_type = 'superadmin'
where lower(username) = 'superadmin'
  and account_type = 'admin';

-- --------------------------------------------------------------------------
-- 2. WIDENED — superadmin keeps admin-level read access
-- --------------------------------------------------------------------------

-- 2a. audit_logs: the full audit trail.
drop policy if exists "audit_logs_select_admin" on public.audit_logs;
create policy "audit_logs_select_admin"
  on public.audit_logs
  for select
  using ((select public.auth_account_type()) in ('admin', 'superadmin'));

-- 2b. visitor_registrations: every visitor record.
drop policy if exists "visitor_registrations_select" on public.visitor_registrations;
create policy "visitor_registrations_select"
  on public.visitor_registrations
  for select
  using (
    visitor_user_id = (select auth.uid())
    or (select public.auth_account_type()) = any (
         array['guard'::account_type, 'admin'::account_type, 'superadmin'::account_type]
       )
  );

-- 2c. visitor_red_list: managing the red list stays with ordinary admins.
drop policy if exists "Admins manage the red list" on public.visitor_red_list;
create policy "Admins manage the red list"
  on public.visitor_red_list
  for all
  to authenticated
  using (public.auth_account_type() in ('admin', 'superadmin'))
  with check (public.auth_account_type() in ('admin', 'superadmin'));

-- 2d. guard_login_network_policy: operational control over guards, so ordinary
-- admins keep it. Created by supabase/guard-login-network-gate-migration.sql,
-- which deliberately wrote it as 'admin' alone because this enum value did not
-- exist yet.
drop policy if exists "Admins manage the guard login network policy"
  on public.guard_login_network_policy;
create policy "Admins manage the guard login network policy"
  on public.guard_login_network_policy
  for all
  to authenticated
  using (public.auth_account_type() in ('admin', 'superadmin'))
  with check (public.auth_account_type() in ('admin', 'superadmin'));

-- --------------------------------------------------------------------------
-- 3. NARROWED — the admin roster becomes superadmin-only, in the database
-- --------------------------------------------------------------------------
-- Before: any admin could read every profiles row.
-- After:  an ordinary admin reads visitors, guards, and their own row. Admin
--         and superadmin rows are invisible to them.
--
-- This is what makes "only a superadmin sees the Admin Roster" a real control
-- rather than a hidden UI card. listAdminAccounts() queries with the caller's
-- own session, so for a plain admin it now returns zero rows even if the
-- Server Action's requireSuperadmin() were somehow bypassed.
--
-- Checked before narrowing — every profiles read in both apps:
--   caller session, own row only   (protected)/layout.tsx, requireAdmin.ts,
--                                  adminLogin.ts, app/guard-login.tsx,
--                                  src/context/AuthContext.tsx     unaffected
--   caller session, guard rows     accounts.ts listGuardAccounts   still allowed
--   caller session, admin rows     accounts.ts listAdminAccounts   intentionally
--                                                                  restricted
--   service_role (bypasses RLS)    createManagedAccount, setGuardAccountStatus,
--                                  setAdminAccountStatus, getOwnAccount,
--                                  updateOwnRecoveryEmail, resetAccountPassword,
--                                  passwordReset.ts, seed-accounts.mjs,
--                                  compare-faces, monthly-archive  unaffected
-- The dashboard, reports, visitors and audit-logs pages read no profiles rows
-- at all; the header username comes from the layout's own-row read.
drop policy if exists "profiles_select" on public.profiles;
create policy "profiles_select"
  on public.profiles
  for select
  using (
    id = (select auth.uid())
    or (select public.auth_account_type()) = 'superadmin'
    or (
      (select public.auth_account_type()) = 'admin'
      and account_type in ('visitor'::account_type, 'guard'::account_type)
    )
  );

-- --------------------------------------------------------------------------
-- 4. Helpers
-- --------------------------------------------------------------------------
create or replace function public.auth_is_superadmin()
returns boolean
language sql
stable
security definer
set search_path to 'public'
as $function$
  select coalesce(public.auth_account_type() = 'superadmin'::account_type, false);
$function$;

comment on function public.auth_is_superadmin() is
  'True when the caller holds the superadmin role. coalesce()d to false so a caller with no profile row is never treated as privileged.';

revoke all on function public.auth_is_superadmin() from public;
revoke all on function public.auth_is_superadmin() from anon;
grant execute on function public.auth_is_superadmin() to authenticated;

-- --------------------------------------------------------------------------
-- 5. Admin block / unblock, authorised and performed by the database
-- --------------------------------------------------------------------------
-- Called by setAdminAccountStatus() with the CALLER's session client, so the
-- superadmin check is made from the caller's own JWT inside the database rather
-- than by a TypeScript comparison the network caller could skip. The Server
-- Action still calls requireSuperadmin() first; this is the layer underneath.
--
-- NOT handled here: syncAuthBan(), which bans/unbans the underlying auth.users
-- row and needs the Auth Admin API. That stays in the Server Action.
--
-- The superadmin role is deliberately exempt from the account_status = 'Active'
-- requirement, consistently with the login screen, the protected layout and
-- requireAdmin(). Break-glass has to work precisely when someone has set the
-- superadmin's status to Blocked directly in the database.
create or replace function public.set_admin_account_status(
  p_target_id uuid,
  p_status public.account_status,
  p_reason text
)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_target_type account_type;
  v_target_label text;
  v_actor_label text;
  v_before account_status;
  v_reason text;
begin
  -- IS DISTINCT FROM, per rpc-null-safe-role-guard-migration.sql: a caller with
  -- no profile row yields NULL, and `NULL <> 'superadmin'` is NULL, which
  -- PL/pgSQL treats as false — the check would not fire and this function
  -- bypasses RLS.
  if public.auth_account_type() is distinct from 'superadmin'::account_type then
    raise exception 'Only a superadmin can change an administrator account''s status.';
  end if;

  v_reason := nullif(btrim(p_reason), '');
  if v_reason is null then
    raise exception 'A reason is required to change an administrator account''s status.';
  end if;

  if p_target_id = auth.uid() then
    raise exception 'You cannot change your own account status.';
  end if;

  select account_type, account_status,
         coalesce(nullif(btrim(username), ''), nullif(btrim(full_name), ''), 'admin')
    into v_target_type, v_before, v_target_label
  from profiles
  where id = p_target_id;

  if v_target_type is null then
    raise exception 'Account not found.';
  end if;

  -- Scoped to administrators on purpose. Guard accounts keep going through
  -- setGuardAccountStatus(), which ordinary admins are still allowed to use.
  if v_target_type is distinct from 'admin'::account_type then
    raise exception 'This action only applies to administrator accounts.';
  end if;

  update profiles
  set account_status = p_status,
      updated_at = now()
  where id = p_target_id;

  select coalesce(nullif(btrim(username), ''), nullif(btrim(full_name), ''), 'superadmin')
    into v_actor_label
  from profiles
  where id = auth.uid();

  insert into audit_logs (
    action, actor_id, actor_label, target_type, target_id, reason, details
  )
  values (
    case when p_status = 'Blocked'::account_status
         then 'Admin account blocked'
         else 'Admin account unblocked' end,
    auth.uid(),
    coalesce(v_actor_label, 'superadmin'),
    'profile',
    p_target_id,
    v_reason,
    jsonb_build_object(
      'targetLabel', v_target_label,
      'before', jsonb_build_object('accountStatus', v_before::text),
      'after',  jsonb_build_object('accountStatus', p_status::text)
    )
  );
end;
$function$;

comment on function public.set_admin_account_status(uuid, public.account_status, text) is
  'Superadmin-only. Blocks or unblocks an administrator account and writes the audit row, authorised inside the database from the caller''s own session. Refuses self-targeting and refuses any target that is not an administrator.';

revoke all on function public.set_admin_account_status(uuid, public.account_status, text) from public;
revoke all on function public.set_admin_account_status(uuid, public.account_status, text) from anon;
grant execute on function public.set_admin_account_status(uuid, public.account_status, text) to authenticated;
