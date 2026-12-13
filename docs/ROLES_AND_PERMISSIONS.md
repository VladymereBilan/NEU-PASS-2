# NEU PASS — roles and permissions

Written for the Capstone 2 revision (December 2026), in answer to the panel's
question about what the superadmin does. The role split described here was
approved and **is implemented** — see section 5 for exactly what was built and
where each half is enforced.

---

## 1. The short answer

NEU PASS has **four** roles, held in `profiles.account_type`, a Postgres enum:
`visitor`, `guard`, `admin`, and `superadmin`.

An **administrator** runs the gate: guards, visitors, the red list, reports,
and the audit log. A **superadmin** decides *who the administrators are*. An
administrator can no longer create a second administrator, block one, reset
one's password, or even see the admin roster.

This replaces the earlier arrangement, in which `superadmin` was merely a
*username* on an ordinary `admin` account — a break-glass login with no extra
permission. The answer to the panel is now: *"Administrator and superadmin are
separate roles. Administrators operate the system; only a superadmin can create
or disable another administrator or reset their credentials. The separation is
enforced in the database and in the server layer, not in the interface."*

---

## 2. Role × function

A filled cell means the role can perform that function through the shipped
applications. "—" means it cannot.

| Function | Visitor | Guard | Administrator | Superadmin |
|---|---|---|---|---|
| **Registration** | | | | |
| Register a visit (consent, ID photo, details, face photo) | Yes, own only | — | — | — |
| View own registration status and visitor pass QR | Yes, own only | — | — | — |
| See the queue of pending registrations | — | Yes, all | Yes, read-only | Yes, read-only |
| Approve a registration (issues pass number, time-in, expiry) | — | **Yes** | — | — |
| Reject a registration with a reason | — | **Yes** | — | — |
| **Checkout** | | | | |
| Scan a visitor pass QR / look a visitor up manually | — | Yes | — | — |
| Complete a checkout on automatic face verification | — | Yes | — | — |
| Complete a checkout without face verification (reason required, audited) | — | **Yes** | — | — |
| **Visitor records** | | | | |
| View all visitor records and export them to CSV | — | — | Yes | Yes |
| View visitor ID and face photos | — | Yes, via signed URL | — | — |
| Run the monthly archive-and-purge off-cycle | — | — | Yes | Yes |
| **Red list** | | | | |
| Add a visitor to the red list (reason required) | — | — | **Yes** | **Yes** |
| Remove a visitor from the red list (reason required) | — | — | **Yes** | **Yes** |
| Read the red list | — | Yes, read-only | Yes | Yes |
| **Guard accounts** | | | | |
| Create a guard account | — | — | Yes | Yes |
| Block / unblock a guard account (reason required) | — | — | Yes | Yes |
| Reset a **guard's** password | — | — | Yes | Yes |
| Change the guard-login IP allowlist | — | — | Yes | Yes |
| **Administrator accounts** | | | | |
| See the Admin Roster | — | — | **No** | **Yes** |
| Create an administrator account | — | — | **No** | **Yes** |
| Block / unblock an administrator account (reason required) | — | — | **No** | **Yes** |
| Reset an **administrator's** password | — | — | **No** | **Yes** |
| Block or unblock one's own account | — | — | No, prevented | No, prevented |
| Reset a superadmin's password from the console | — | — | **No** | **No** |
| Change one's own recovery email | — | — | Yes | Yes |
| **Oversight** | | | | |
| Read the full audit log | — | — | Yes | Yes |
| View the dashboard and reports | — | Yes, own summary screens | Yes, full | Yes, full |
| **Network / system** | | | | |
| Change the admin-console intranet allowlist | — | — | No — deployment config | No — deployment config |

There is no function an administrator may perform that a superadmin may not.
The split adds a tier above, it does not divide the work in two.

**A superadmin's own credentials cannot be reset from the console by anyone,
including another superadmin.** They are held outside the system (section 4).

---

## 3. Where each permission is actually enforced

Worth stating in the paper, because the table above is enforced in four
different places rather than by a single check:

1. **Row Level Security**, on every table. The role itself is read by
   `auth_account_type()`, a `SECURITY DEFINER` function that returns the
   caller's own `profiles.account_type`. Notably, **guards have no `UPDATE`
   policy on `visitor_registrations` at all** — they cannot write arbitrary
   column values even though they are the ones who approve visitors.
2. **`SECURITY DEFINER` RPCs** for every state transition — `approve_visitor`,
   `reject_visitor`, `complete_checkout`, `log_checkout_override`, and now
   `set_admin_account_status` — each re-checking the caller's role *and*
   `account_status` internally. This is why a guard can approve a visitor
   without holding write access to the table.
3. **Server-side checks in admin-web**, via `requireAdmin()` /
   `requireAdminActor()` / `requireSuperadmin()` / `requireSuperadminActor()`.
   Every Server Action calls one before touching the `service_role` client,
   because a Server Action is reachable directly over the network regardless of
   which page renders its button.
4. **Storage policies**: the `visitor-ids` and `visitor-faces` buckets are
   private. A visitor can read and write only their own `{auth.uid()}/` folder;
   guards can read across both buckets; nothing is ever a public URL.

A note on the role guards in (2): they are written `IS DISTINCT FROM`, not
`<>`. For a caller with no profile row `auth_account_type()` returns `NULL`,
and `NULL <> 'guard'` evaluates to `NULL`, which PL/pgSQL treats as false — the
check would not fire and, because these functions bypass RLS, the write would
succeed. That was a real, verified-exploitable bypass, fixed in
`supabase/rpc-null-safe-role-guard-migration.sql`. A companion gap was fixed in
`supabase/reject-visitor-status-guard-migration.sql`: `reject_visitor(uuid, text)`
checked the role but not `account_status`, so a *blocked* guard could still
reject registrations. Two unused functions that reached the same write with
weaker guards were dropped in the same migration.

### 3.1 Which layer enforces which half of the superadmin split

This distinction matters and is easy to overclaim, so it is stated plainly.

Administrator management in admin-web runs through the `service_role` client,
**which bypasses RLS entirely**. RLS therefore cannot gate all of it. The
division is:

| Function | Enforced in the database | Enforced in the server layer |
|---|---|---|
| Admin roster visibility | **Yes** — `profiles_select` | Yes — `requireSuperadmin()` |
| Block / unblock an admin | **Yes** — `set_admin_account_status()` | Yes — `requireSuperadmin()` |
| Create an administrator account | **No — not possible** | **Yes, and only here** |
| Reset an administrator's password | **No — not possible** | **Yes, and only here** |

**Creating an account and resetting a password are enforced in the server layer
only.** Both require the Supabase Auth Admin API — `createUser()` and
`updateUserById()` — which cannot be called from SQL at any privilege level, so
there is no database-side check to pair them with. `requireSuperadmin()` in the
Server Action is the sole enforcement point for those two functions. This is a
property of the platform, not an omission, and it is the honest limit of the
"enforced in the database" claim.

The other two **are** enforced in the database, and were verified there against
the live project with real sessions rather than through the UI:

- `profiles_select` lets an ordinary administrator read visitors, guards, and
  **their own row** — nothing else. Another administrator's row and every
  superadmin's row are invisible to them. (Self-visibility is unavoidable and
  required: `requireAdmin()`, `getOwnAccount()` and the protected layout all
  read the caller's own row.) `listAdminAccounts()` deliberately keeps querying
  with the **caller's** session rather than `service_role`, which is what makes
  this policy apply to it at all.
- `set_admin_account_status()` performs the status write itself, authorised
  from the caller's own JWT inside the database. It refuses a non-superadmin,
  refuses a blank reason, refuses self-targeting, refuses any target that is
  not an administrator, and writes the audit row in the same function.

---

## 4. The superadmin accounts

Two accounts hold `account_type = 'superadmin'`, seeded by
`scripts/seed-accounts.mjs`:

| Username | Held by | Password |
|---|---|---|
| `superadmin` | whoever holds emergency access (adviser / Commander Reggie) | generated by the seed script, printed **once**, on the run that creates it |
| `superadmin2` | the co-proponent | read from `SUPERADMIN2_PASSWORD` in the root `.env.local`; never printed by the script, never committed |

**There are two on purpose.** Once administrator creation sits behind this role,
losing the only superadmin credentials means nobody can create an administrator
again without direct database access. A second holder is the cheapest insurance
against that. If `SUPERADMIN2_PASSWORD` is unset the script skips that account
with a notice rather than creating it with a weak default — a privileged account
with a guessable password is worse than no second account.

What is special about the role beyond the permissions in section 2:

| Behaviour | Where |
|---|---|
| Can sign in even when `account_status = 'Blocked'` | `actions/adminLogin.ts`, `(protected)/layout.tsx`, `lib/requireAdmin.ts` |
| Not listed in the Admin Roster | excluded by role — the roster filters `account_type = 'admin'` |
| Cannot be blocked or unblocked from the console | `set_admin_account_status()` refuses any non-administrator target |
| Cannot have its password reset from the console | `resetAccountPassword()` accepts only guard and admin targets |
| Header badge reads **SUPERADMIN** | `components/AdminShell.tsx` |

### The `Active`-status inconsistency, resolved

The previous revision of this document recorded that `requireAdmin()` enforced
`account_status === 'Active'` with **no** superuser exemption, unlike the login
screen and the protected layout — so a break-glass account somehow set to
`Blocked` directly in the database could sign in and see the console while every
Server Action failed.

**Resolved, in the permissive direction**: the superadmin role is exempt from
the `Active` check in all three places, and in `set_admin_account_status()` as
well. Break-glass recovery has to work precisely when someone has blocked the
account directly in the database, which is the only situation where this is
reachable at all. Ordinary administrators are still stopped by their status,
which is what keeps the console's Block button meaningful.

### Retired: `isSuperuserUsername()`

Before the role existed, every check that needed to treat the break-glass
account specially matched on its **username**. That helper is gone and nothing
imports it: authorization now reads the role. The usernames survive only as seed
identity in `scripts/seed-accounts.mjs`. If you find yourself reaching for a
username comparison to decide what someone may do, use the role — that is the
point of the split.

---

## 5. What the split touched

**Migrations** — two files, because Postgres cannot *use* an enum value in the
same transaction that *adds* it:

1. `supabase/superadmin-enum-value-migration.sql` — one statement,
   `alter type public.account_type add value 'superadmin'`. One-way: the value
   can never be removed (section 6).
2. `supabase/superadmin-role-migration.sql` — promotes the existing account by
   username, rewrites the policies below, and adds `auth_is_superadmin()` and
   `set_admin_account_status()`.

**Every RLS policy that referenced `admin`** — enumerated from the live
database, because the core policies are not in this repo. There were five, and
all five were touched:

| # | Table | Policy | Change |
|---|---|---|---|
| 1 | `public.audit_logs` | `audit_logs_select_admin` | **widened** to `('admin','superadmin')` |
| 2 | `public.visitor_registrations` | `visitor_registrations_select` | **widened** to `('guard','admin','superadmin')` |
| 3 | `public.visitor_red_list` | `Admins manage the red list` | **widened** to `('admin','superadmin')` |
| 4 | `public.guard_login_network_policy` | `Admins manage the guard login network policy` | **widened** to `('admin','superadmin')` |
| 5 | `public.profiles` | `profiles_select` | **NARROWED** — see section 3.1 |

Policy 5 is the only one that restricts rather than widens. The existing
`(select auth_account_type())` wrapping was preserved everywhere it was already
present: that form is what stops the helper being re-evaluated per row (the
`auth_rls_initplan` advisor), and dropping it would have traded a security fix
for a performance regression.

**No RPC needed widening.** A function-source sweep found that no stored
procedure gates on `admin` at all — the administrator-side privileged operations
all run through admin-web Server Actions on the `service_role` client, never
through RPCs. The three `admin_login_*` functions match the word only in their
names; they are lockout helpers keyed by a text key. **Storage policies**
reference only `guard` and the owner's folder, so a superadmin has no more
access to visitor photographs than an administrator does — which is none.

**Application files:**

| File | Change |
|---|---|
| `admin-web/src/lib/requireAdmin.ts` | admits both roles; adds `requireSuperadmin()` / `requireSuperadminActor()`; resolves the `Active` inconsistency |
| `admin-web/src/actions/accounts.ts` | `listAdminAccounts`, `createAdminAccount`, `setAdminAccountStatus` and the admin branch of `resetAccountPassword` require superadmin; roster filters by role, not username; status write routed through the new RPC; adds `getConsoleRole()` |
| `admin-web/app/(protected)/layout.tsx` | admits both roles; passes the role to `AdminShell` |
| `admin-web/src/components/AdminShell.tsx` | `accountType` prop; badge reads SUPERADMIN |
| `admin-web/app/(protected)/users/page.tsx` | Create Admin Account and Admin Roster render only for a superadmin; the right column is then the Red List alone |
| `admin-web/src/actions/adminLogin.ts` | admits both roles; blocked-login exemption keys on the role |
| `admin-web/src/actions/passwordReset.ts` | forgot-password lookup covers both roles, so promoting the account did not silently remove it from its own recovery path |
| `admin-web/src/lib/syntheticAuth.ts` | `isSuperuserUsername()` retired |
| `scripts/seed-accounts.mjs` | seeds both superadmins with `account_type = 'superadmin'`; `superadmin2` reads `SUPERADMIN2_PASSWORD` |

**Not affected:** the guard mobile app (it never reads `admin`) and the visitor
flow.

**Known follow-up:** the `monthly-archive` Edge Function emails its run summary
to `account_type = 'admin'` only. No superadmin currently has a recovery email
set, so nothing is missed today, but a superadmin that sets one would not be
notified. Left as-is deliberately rather than editing the source without
redeploying it, which would leave the file and the deployment out of step.

---

## 6. Risks accepted

- **Enum values cannot be removed.** `alter type ... add value` is one-way; a
  rollback leaves an unused value in the enum forever. Accepted.
- **Lockout risk.** If every superadmin credential is lost, nobody can create an
  administrator without direct database access. This is the whole point of the
  change and also its main hazard — mitigated by seeding two accounts held by
  different people, which still needs a documented custody arrangement rather
  than only a convention.
- **Server-layer-only enforcement** for administrator creation and password
  reset, per section 3.1. Not a gap that can be closed in SQL.

---

## 7. Paper-ready wording

> NEU PASS implements role-based access control with four roles held in the
> `account_type` column of the `profiles` table: **visitor**, **guard**,
> **administrator**, and **superadmin**. Authorization is enforced at four
> layers rather than in the user interface alone: PostgreSQL Row Level Security
> policies on every table, keyed to the authenticated user through a
> `SECURITY DEFINER` helper function; privileged state transitions exposed only
> as `SECURITY DEFINER` stored procedures that re-verify the caller's role and
> account status internally; server-side verification in every Next.js Server
> Action before any service-role credential is used; and per-user Storage
> policies restricting access to identification and facial photographs. Guards,
> for example, hold no direct write permission on the visitor registration table
> at all — they can only effect the specific transitions the stored procedures
> allow.
>
> The system separates operation of the gate from control of the accounts that
> operate it. An administrator manages guard accounts, visitor records, the red
> list, reporting, and the audit log. A superadmin additionally holds exclusive
> authority over administrator accounts: only a superadmin may create an
> administrator, suspend or restore one, reset an administrator's credentials,
> or view the administrator roster at all. No function available to an
> administrator is withheld from a superadmin; the distinction adds a tier of
> authority over account provisioning rather than partitioning the workload. Two
> superadmin accounts are provisioned to separate holders, because once
> administrator provisioning is confined to that role, the loss of a single
> credential would otherwise leave the institution unable to appoint an
> administrator without direct database intervention.
>
> The researchers note precisely where each half of this separation is
> enforced, as the distinction is material. Administrator roster visibility and
> administrator suspension are enforced **in the database**: a Row Level
> Security policy restricts an administrator to reading visitor, guard, and
> their own account records, so administrator records are not disclosed to them
> by the data layer irrespective of the interface; and suspension is performed
> by a `SECURITY DEFINER` stored procedure that authorises the operation from
> the caller's own authenticated session, refusing a non-superadmin caller, a
> blank justification, self-targeting, and any target that is not an
> administrator. Administrator account creation and credential reset are
> enforced **in the server layer only**, because both require the platform's
> authentication administration interface, which is not callable from SQL at any
> privilege level; for these two operations the server-side role verification
> performed before any privileged credential is used is the sole enforcement
> point. This is a constraint of the hosting platform rather than a deficiency
> of the design, and is stated explicitly so that the enforcement claim is not
> read more broadly than it holds.
>
> Both account-suspension operations and every red-list change require a written
> justification, which is recorded in the audit log together with the
> responsible personnel, the affected record, and the account status before and
> after the change.
