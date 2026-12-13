# NEU PASS — roles and permissions

Written for the Capstone 2 revision (December 2026), in answer to the panel's
question about what the superadmin does. Section 5 is a **proposal awaiting
approval** and is not implemented.

---

## 1. The short answer

**There is no superadmin role in NEU PASS.** The system has exactly three
roles, held in `profiles.account_type`, a Postgres enum whose only values are
`visitor`, `guard`, and `admin`.

There *is* a single account whose username is `superadmin`, but its
`account_type` is `admin` and its permissions are identical to any other
administrator's. It is a **break-glass account**, not a tier: its only
difference is that it can still sign in when its `account_status` is `Blocked`,
and that the console neither lists it nor lets it be managed. See section 4.

So the honest answer to the panel is: *"Administrator is currently the only
privileged role. Everything an administrator can do, every administrator can
do. We have identified a separation-of-duties gap and propose splitting it —
section 5."*

---

## 2. Role × function

A filled cell means the role can perform that function through the shipped
applications. "—" means it cannot.

| Function | Visitor | Guard | Administrator |
|---|---|---|---|
| **Registration** | | | |
| Register a visit (consent, ID photo, details, face photo) | Yes, own only | — | — |
| View own registration status and visitor pass QR | Yes, own only | — | — |
| See the queue of pending registrations | — | Yes, all | Yes, read-only |
| Approve a registration (issues pass number, time-in, expiry) | — | **Yes** | — |
| Reject a registration with a reason | — | **Yes** | — |
| **Checkout** | | | |
| Scan a visitor pass QR / look a visitor up manually | — | Yes | — |
| Complete a checkout on automatic face verification | — | Yes | — |
| Complete a checkout without face verification (reason required, audited) | — | **Yes** | — |
| **Visitor records** | | | |
| View all visitor records and export them to CSV | — | — | Yes |
| View visitor ID and face photos | — | Yes, via signed URL | — |
| Run the monthly archive-and-purge off-cycle | — | — | Yes |
| **Red list** | | | |
| Add a visitor to the red list (reason required) | — | — | **Yes** |
| Remove a visitor from the red list (reason required) | — | — | **Yes** |
| Read the red list | — | Yes, read-only | Yes |
| **Accounts** | | | |
| Create a guard account | — | — | Yes |
| Block / unblock a guard account (reason required) | — | — | Yes |
| Create another admin account | — | — | **Yes** |
| Block / unblock another admin account (reason required) | — | — | **Yes** |
| Block one's own account | — | — | No, prevented |
| Reset any guard's or admin's password | — | — | **Yes** |
| Change one's own recovery email | — | — | Yes |
| **Oversight** | | | |
| Read the full audit log | — | — | Yes |
| View the dashboard and reports | — | Yes, own summary screens | Yes, full |
| **Network / system** | | | |
| Change the intranet IP allowlist | — | — | No — deployment config, not in the app |

The bolded cells are the concern: creating administrators, blocking
administrators, resetting any password, and managing the red list are all
available to *every* administrator. There is no role above them, and no
administrator action requires a second person.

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
   `reject_visitor`, `complete_checkout`, `log_checkout_override` — each
   re-checking the caller's role *and* `account_status` internally. This is why
   a guard can approve a visitor without holding write access to the table.
3. **Server-side checks in admin-web**, via `requireAdmin()` /
   `requireAdminActor()`. Every Server Action calls one before touching the
   `service_role` client, because a Server Action is reachable directly over
   the network regardless of which page renders its button.
4. **Storage policies**: the `visitor-ids` and `visitor-faces` buckets are
   private. A visitor can read and write only their own `{auth.uid()}/` folder;
   guards can read across both buckets; nothing is ever a public URL.

A note on the role guards in (2): they are written `IS DISTINCT FROM`, not
`<>`. For a caller with no profile row `auth_account_type()` returns `NULL`,
and `NULL <> 'guard'` evaluates to `NULL`, which PL/pgSQL treats as false — the
check would not fire and, because these functions bypass RLS, the write would
succeed. That was a real, verified-exploitable bypass, fixed in
`supabase/rpc-null-safe-role-guard-migration.sql`.

---

## 4. The `superadmin` account as it exists today

Defined by `isSuperuserUsername()` in `admin-web/src/lib/syntheticAuth.ts`,
which matches the single username `superadmin`. It is seeded by
`scripts/seed-accounts.mjs` and its credentials are held outside the system.

What is actually different about it:

| Behaviour | Where |
|---|---|
| Can sign in even when `account_status = 'Blocked'` | `actions/adminLogin.ts`, `(protected)/layout.tsx` |
| Hidden from the Admin Roster | `listAdminAccounts()` filters it out |
| Cannot be blocked or unblocked from the console | `setAdminAccountStatus()` refuses it |
| Cannot have its password reset from the console | `resetAccountPassword()` refuses it |

What is **not** different: its `account_type` is `admin`, so every RLS policy,
every RPC role check, and every `requireAdmin()` call treats it exactly like
any other administrator. It has no extra capability whatsoever.

Its purpose is recovery: if the only other admin account is blocked,
misconfigured, or its password lost, this one still logs in.

One inconsistency found while documenting this: `requireAdmin()` enforces
`account_status === 'Active'` with **no** superuser exemption, unlike the login
screen and the protected layout. So a `superadmin` account that was somehow set
to `Blocked` directly in the database could sign in and see the console, but
every Server Action would fail. It cannot happen through the UI (the console
refuses to block it), so this is a latent inconsistency rather than a live bug —
but if the split in section 5 is approved, that is the moment to align it.

---

## 5. PROPOSED — a real superadmin role (NOT IMPLEMENTED)

Awaiting approval. Nothing below has been built.

### 5.1 The split

Introduce a fourth `account_type`, `superadmin`, and move the
account-management functions up to it:

| Function | Guard | Administrator | Superadmin |
|---|---|---|---|
| Approve / reject registrations, checkout | Yes | — | — |
| Visitor records, dashboard, reports, CSV export | — | Yes | Yes |
| Manage the red list (add / remove, with reason) | Read-only | Yes | Yes |
| Create guard accounts | — | Yes | Yes |
| Block / unblock guard accounts | — | Yes | Yes |
| Reset a **guard's** password | — | Yes | Yes |
| **Create admin accounts** | — | **No** | **Yes** |
| **Block / unblock admin accounts** | — | **No** | **Yes** |
| **Reset an admin's password** | — | **No** | **Yes** |
| **See the Create Admin Account + Admin Roster cards** | — | **No** | **Yes** |
| Read the full audit log | — | Yes | Yes |
| Run the monthly archive off-cycle | — | Yes | Yes |

The principle: an administrator runs the gate (guards, visitors, the red list,
reports). A superadmin decides *who the administrators are*. An administrator
can no longer create a second administrator, nor lock another administrator out,
nor take over an administrator account by resetting its password.

### 5.2 What it would touch

**Migration** — one new file, `supabase/superadmin-role-migration.sql`:

- `alter type public.account_type add value 'superadmin';` — additive, so no
  existing row changes meaning. Note that in Postgres a new enum value **cannot
  be added inside a transaction block that then uses it**, so this must be its
  own migration, applied before any code that references the value.
- Promote the existing `superadmin` account:
  `update profiles set account_type = 'superadmin' where lower(username) = 'superadmin';`
- Audit every RLS policy that currently reads `auth_account_type() = 'admin'`.
  Each one needs a deliberate decision: most become
  `in ('admin','superadmin')` so a superadmin keeps admin-level read access,
  but any policy that should be superadmin-only must *not* be widened. **This
  is the risky part** — a policy left as `= 'admin'` silently locks the
  superadmin out of its own data, and the core policies are not in this repo
  (they were provisioned directly against the project), so they have to be
  enumerated from the live database first.
- The same audit for the RPC role guards, keeping the `IS DISTINCT FROM` form.

**Application files:**

| File | Change |
|---|---|
| `admin-web/src/lib/requireAdmin.ts` | Accept both roles; add `requireSuperadmin()`; resolve the `account_status` inconsistency from section 4 |
| `admin-web/src/actions/accounts.ts` | `createAdminAccount`, `setAdminAccountStatus`, and the admin branch of `resetAccountPassword` move to `requireSuperadmin()`; `listAdminAccounts` likewise |
| `admin-web/app/(protected)/users/page.tsx` | Hide the Create Admin Account and Admin Roster cards unless the viewer is a superadmin; the right column then holds only the Red List for an ordinary admin |
| `admin-web/app/(protected)/layout.tsx` | Admit both roles; pass the role down to `AdminShell` |
| `admin-web/src/actions/adminLogin.ts` | Admit both roles |
| `admin-web/src/lib/syntheticAuth.ts` | `isSuperuserUsername()` becomes redundant as an authorization concept once the role is real — decide explicitly whether to keep it for the blocked-account login exemption or retire it |
| `scripts/seed-accounts.mjs` | Seed the account with `account_type = 'superadmin'` |
| `docs/ROLES_AND_PERMISSIONS.md` | Fold section 5 into section 2 |

**Not affected:** the guard mobile app (it never reads `admin`), and the
visitor flow.

### 5.3 Risks to weigh before approving

- **Enum values cannot be removed.** `alter type ... add value` is one-way; a
  rollback means leaving an unused value in the enum forever.
- **Lockout risk.** If the superadmin credentials are lost *after* admin
  creation moves behind that role, nobody can create another administrator
  without direct database access. Today any admin can. This is the whole point
  of the change, and also its main hazard — it needs a documented custody
  arrangement for those credentials before it ships.
- **One account is a single point of failure.** Consider seeding two
  superadmin accounts held by different people.
- **The RLS audit is the real work**, not the UI. The policies live only in the
  database, so step one of implementation is enumerating them, not editing code.

---

## 6. Paper-ready wording

> NEU PASS implements role-based access control with three roles held in the
> `account_type` column of the `profiles` table: **visitor**, **guard**, and
> **administrator**. Authorization is enforced at four layers rather than in the
> user interface alone: PostgreSQL Row Level Security policies on every table,
> keyed to the authenticated user through a `SECURITY DEFINER` helper function;
> privileged state transitions exposed only as `SECURITY DEFINER` stored
> procedures that re-verify the caller's role and account status internally;
> server-side verification in every Next.js Server Action before any
> service-role credential is used; and per-user Storage policies restricting
> access to identification and facial photographs. Guards, for example, hold no
> direct write permission on the visitor registration table at all — they can
> only effect the specific transitions the stored procedures allow.
>
> The system does not currently implement a distinct superadmin role. A single
> designated administrator account functions as a break-glass recovery account:
> it is excluded from the account-management interface and is permitted to
> authenticate even when administratively disabled, but it holds no permissions
> beyond those of any other administrator. Consequently, every administrator
> can presently create additional administrator accounts, disable other
> administrator accounts, and reset their credentials. The researchers identify
> this as a separation-of-duties limitation and document a proposed role split,
> in which administrators retain operational control of guards, visitors, the
> red list, and reporting, while a superadmin role assumes exclusive authority
> over administrator account provisioning, suspension, and credential reset.
