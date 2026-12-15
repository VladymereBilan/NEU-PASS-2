# NEU PASS — Capstone 2 major revisions

December 2026. One commit per panel item, in the order 1 → 2 → 5 → 6 → 3 → 7 → 8,
plus item 4 as documentation.

| # | Item | Commit |
|---|---|---|
| 1 | Intranet-only access | `Item 1: restrict the web app to the NEU network…` |
| 2 | Remove the ID surrender requirement | `Item 2: state that visitors keep their ID…` |
| 3 | Red list | `Item 3: red list — admin management, registration block, guard-side flag` |
| 4 | Superadmin functions (documentation) | `Item 4: document roles and permissions…` |
| 5 | Audit Logs: Actor → Personnel | `Item 5: label audit log entries 'Personnel'…` |
| 6 | Audit Logs: expandable details with reason | `Item 6: audit log reason + details…` |
| 7 | Remove Matched / Not Matched at checkout (**superseded** — facial verification moved to registration, 14 Dec) | `Item 7: remove the Matched / Not Matched selector…`, then `Move facial verification from checkout to registration` |
| 8 | ID number format per ID type | `Item 8: validate the ID number against the selected ID type's real format` |

---

## ⚠ Read this first — deployment order

**ALL APPLIED — 13 December 2026, against the live project
`bhqxgfjpqavbaeuwqxgw` (production).** Nothing in this section is outstanding
any more. It is kept as the record of what was applied, in order:

| # | Migration / step | Verified by |
|---|---|---|
| 1 | `supabase/audit-log-details-migration.sql` | `reason` text + `details` jsonb present, both nullable; **0 of 58** existing rows backfilled |
| 2 | `supabase/red-list-migration.sql` | table created, RLS on, 2 policies, 4 indexes, 2 new `visitor_registrations` columns |
| 3 | `supabase/checkout-override-audit-migration.sql` | `SECURITY DEFINER`; EXECUTE held by `authenticated` only — not `anon`, not `PUBLIC` |
| 4 | `supabase/id-number-format-migration.sql` | constraint present with `convalidated = false`; all 7 existing rows happen to pass it anyway |
| 5 | `supabase functions deploy check-red-list-face` | ACTIVE v1, `verify_jwt` on; live POST returns a clean `401`, GET returns `405` |

A clean `401` rather than a boot error is what proves the function's
`../_shared/rateLimit.ts` import resolved and its AWS secrets are present.
`consume_ai_rate_limit` accepts an arbitrary function name, so the new function
needed no registration.

Three further migrations were applied after these, in this order:

| # | Migration | What it is |
|---|---|---|
| 6 | `supabase/audit-trigger-enrichment-migration.sql` | finishes item 6 — see below |
| 7 | `supabase/guard-login-network-gate-migration.sql` | the item 1 follow-up, shipped **off** |
| 8 | `supabase/reject-visitor-status-guard-migration.sql` | a blocked guard could still reject registrations |
| 9 | `supabase/superadmin-enum-value-migration.sql` + `supabase/superadmin-role-migration.sql` | item 4's proposed split, now implemented |

### Applied 14 December 2026 — facial verification moved to registration

| # | Migration / step | Verified by |
|---|---|---|
| 10 | `supabase/registration-face-match-migration.sql` | `id_face_match_score` present (numeric, nullable) with its 0–100 check constraint; `log_checkout_override`'s ACL now `{postgres, service_role}` — `authenticated` dropped |
| 11 | `supabase functions deploy compare-faces` | ACTIVE v9; live POST with an anon key returns our own `401 {"reason":"An active session is required.","threshold":90}` (so the `_shared/rateLimit.ts` import resolved, the AWS secrets are present, and the new 90 default is live), GET returns `405` |
| 12 | `supabase functions deploy monthly-archive` | redeployed only to add `id_face_match_score` to `CSV_COLUMNS` — see the warning below |

> **⚠ The `compare-faces` redeploy and the new guard APK must ship together.**
> The deployed function no longer accepts the checkout-time body
> (`{visitorId, targetImageBase64}`); it takes `{idImagePath, faceImagePath}`.
> An **older APK still in someone's hands will get a 400 from "Verify Face" at
> checkout** — it cannot fall back, because the old mode's body is gone. The
> new APK has no Verify Face button at all, so build and distribute it before
> relying on checkout in the field. Nothing else regresses: approval, the QR
> scan, and `complete_checkout` are untouched.

> **Why `monthly-archive` was redeployed too.** The archive run **purges** the
> rows it exports. A column missing from `CSV_COLUMNS` is not merely absent
> from the CSV — it is permanently gone at the next run. `id_face_match_score`
> was added there for that reason, which changes the archive CSV's column
> count by one from the next run onward.

---

## Item 1 — Intranet only

**What changed.** `admin-web/middleware.ts` now resolves the caller's IP and
checks it against a configured allowlist before anything else runs (before the
Supabase session cookie is even refreshed). A mismatch rewrites the request to
a new `/access-restricted` page with HTTP 403 — a rewrite, not a redirect, so
the address bar keeps the URL that was asked for.

Two environment variables:

- `ALLOWED_IP_RANGES` — comma/whitespace-separated CIDRs and bare addresses,
  IPv4 and IPv6. Unparseable entries are skipped rather than crashing the app.
- `IP_ALLOWLIST_SCOPE` — `off` (default) | `admin` (console only) | `all`
  (console + visitor flow).

`admin` is the intended production setting. **The visitor flow deliberately
stays open under `admin` scope**: walk-up visitors register from their own
phones on mobile data, so an NEU allowlist in front of `/visit` would reject
every legitimate visitor at the gate. `all` mode is built and documented for
when NEU provides gate Wi-Fi — `docs/INTRANET_SETUP.md` §3 has the switchover
procedure, including the verification step to do *before* relying on it.

`/privacy` stays public in every scope, because the Google Play listing for the
guard app points at it and Play rejects a privacy-policy URL an anonymous
crawler cannot fetch.

Fails **open** when no ranges are configured and when the scope value is
unrecognized, so neither a typo nor a half-finished setup can lock everyone out
of the live site. Fails **closed** on an unknown client IP.

**Files:** `admin-web/middleware.ts`, `admin-web/src/lib/ipAllowlist.ts` (new),
`admin-web/app/access-restricted/page.tsx` (new), `docs/INTRANET_SETUP.md` (new).
**Migrations:** none.

**How to test.**

1. Locally, with neither variable set: `cd admin-web && npm run dev`. Everything
   works as before — the default scope is `off`.
2. In `admin-web/.env.local` set `IP_ALLOWLIST_SCOPE=admin` and
   `ALLOWED_IP_RANGES=203.0.113.0/24`, restart `npm run dev`. Open
   `http://localhost:3000/login` → the "Access restricted to the NEU network"
   page. Open `http://localhost:3000/visit` → still works. That is `admin` scope
   in one screen.
3. Change to `IP_ALLOWLIST_SCOPE=all`, restart. `/visit` now shows the
   restricted page too. `/privacy` keeps working in both.
4. ~~To browse locally *with* the scope on, add loopback:
   `ALLOWED_IP_RANGES=127.0.0.1/32,::1/128,203.0.113.0/24`.~~
   **Wrong — corrected 13 Dec 2026.** This does not work. A direct local request
   carries neither `x-real-ip` nor `x-forwarded-for`, so `getClientIp()` returns
   `null` and `evaluateRequestAccess()` fails closed *before* the ranges are
   consulted — no range list can help. To browse locally with the scope on,
   send a header instead (`curl -H "x-real-ip: 203.0.113.5" …`), or leave the
   scope `off` locally, which is what the code comment recommends.
5. **Defense demo on the live site:** set `IP_ALLOWLIST_SCOPE=admin` and
   `ALLOWED_IP_RANGES=203.0.113.0/24` in Vercel and redeploy.
   `203.0.113.0/24` is a reserved documentation range (RFC 5737) nobody can be
   on, so `neu-pass.com/login` shows the block page for everyone while
   `neu-pass.com/visit` keeps working. The block page prints the viewer's own
   IP, which is what NEU IT needs to allowlist a real campus location.
   Afterwards set the scope back to `off` (or to the real ranges).
6. Rollback is deleting the env var and redeploying. There is no database
   state behind this feature.

The IP matching itself was verified with 52 assertions covering IPv4 and IPv6
CIDR boundaries, IPv4-mapped IPv6 addresses, `/0` and `/32` edges, malformed
input, each scope's path rules, and the fail-open/fail-closed branches.

### Verified on the live site — 16 December 2026

Header spoofing was tested end-to-end against `neu-pass.com/login` with the
restriction actually enabled in Production (scope `admin`, ranges
`203.0.113.0/24`). A baseline request with no special headers returned **403**,
and so did every spoofing attempt: `X-Forwarded-For` and `X-Real-IP` set to
`203.0.113.5` individually and together, lowercased, as a multi-hop list with
the forged address leftmost, plus forged `x-vercel-forwarded-for` and
`x-neu-pass-client-ip`. The block page reported the same real caller IP in
every case, which shows Vercel overwrites those headers rather than appending —
the spoofed value never reaches the matching logic. **No code change was
needed.** Full table in `docs/INTRANET_SETUP.md` section 2.

An earlier run of this same test was *inconclusive*, which is worth recording
as a method note: the spoofed request came back 200, but so did the baseline,
because the env vars were present without the scope being in effect. A
spoofing test proves nothing unless the baseline is confirmed blocked first.

One real defect was found and fixed while testing (commit `7875c72`):
middleware set `x-neu-pass-client-ip` only on the blocked path, and
`/access-restricted` is in `ALWAYS_PUBLIC_PREFIXES`, so a direct request
carrying that header had it passed through and displayed by the page. It is now
overwritten on allowed and blocked paths alike. Impact was cosmetic and
self-inflicted — no data exposure, and the allowlist decision never read that
header — but the code comment had claimed a guarantee the code did not make.

---

## Item 2 — ID surrender

**The audit result comes first, because it changes what this item is.** I
grepped all three applications, the SQL, the Edge Functions, and the privacy
policy for `surrender`, `ID held`, `return ID`, `hand over`, `deposit`,
`claim your ID`, `collateral`, and `leave your ID`. **Zero hits.** No surrender
step, field, status, label, or instruction has ever existed in this codebase.
The ID is photographed for Textract and visually compared against the face
photo by a guard; it is never taken. So there was nothing to delete.

**What changed** (your option (b)) is making the policy explicit where it is
actually read — because the manual logbook process NEU used before *did*
require leaving an ID, and visitors arrive expecting to:

- **Consent screen**: a "Keep your ID with you" panel explaining the photo is
  only for reading details, and that facial verification is what verifies
  identity.
- **Visitor pass screen**: the same point in one line — this is the screen a
  visitor actually has open while standing at the gate.
- **Guard pending card**: a note telling the guard not to collect the ID, and
  that checkout verification confirms the person leaving.

(All three were reworded on 14 December, when facial verification moved to
registration — see the update at the end of this item.)

**Files:** `admin-web/app/visit/(register)/page.tsx`,
`admin-web/app/visit/status/page.tsx`, `app/(guard)/pending.tsx`.
**Migrations:** none. No schema, status, or stored-field change, so **existing
records are untouched and render exactly as before.**

**How to test.** Open `/visit` → the green "Keep your ID with you" panel is
below the consent box. Register, have a guard approve, then open `/visit/status`
→ the line under the QR code. In the guard app's Pending tab, each card shows
the guard-facing note above Approve/Reject. Open an old completed visit in
admin-web → Visitors page renders as before.

### Update, 14 December 2026 — what now replaces the surrendered card

All three of those notices said identity was assured by facial verification
**at checkout**. That is no longer where it happens (see the new item below),
so all three were rewritten, and a fourth was added:

- **Consent screen**: "You photograph it here so we can read your details and
  match them to your photo — your identity is verified when you register, not
  when you leave."
- **Face step** (new): a "You only do this once" panel — the photo is matched
  to the face on the ID just photographed, and no second photo is needed at
  checkout.
- **Visitor pass screen**: "Your photo was already matched to your ID when you
  registered, so checking out is just this pass being scanned."
- **Guard pending card**: "Facial verification happens here, at registration,
  not at checkout — so this is the check."

The substance of item 2 is unchanged: the ID is still never collected. What
changed is *which* automated check stands in for the card, and when it runs.

---

## Item 3 — Red list

**What changed.** A new `visitor_red_list` table with RLS: admins manage it,
guards have `SELECT` only, and visitors have no policy at all — so the list,
and the fact of being on it, is invisible to them. Entries are **lifted**
(`removed_at` / `removed_by` / `removal_reason`), never deleted, so both the
original listing and the decision to lift it stay on the record.

A **Red List card** sits in the Users page right column, below Admin Accounts,
lining up with the guard roster on the left. Admins search *past registrations*
by name or ID number rather than typing details by hand — enforcement matches
on the ID number, so a typo'd number would create an entry that silently never
matches anyone. Add and remove each require a typed reason and write an audit
row carrying it. The card shows name, ID type/number, reason, who added them,
and when.

**Enforcement:**

- **ID number → block.** `submitVisitorRegistration` looks the normalized ID
  number up with the `service_role` client and refuses the registration. The
  visitor is told only *"Please proceed to the guard on duty at the gate"* —
  not that a red list exists, not why they are on it. The attempt is audited
  with the listing's reason.
- **Face → flag, never a block.** A new `check-red-list-face` Edge Function
  (modelled on the existing `check-duplicate-face`) compares the registrant's
  face against each active entry's stored photo. The result is written to the
  registration, and the guard's Pending screen shows a red banner. A
  Rekognition false positive must not deny entry by itself. It is **skipped
  entirely when no active entry has a face photo**, so an empty red list costs
  no invocation and no AWS call.
- **Guard side.** The Pending card gets a red border and banner — worded
  differently for an ID match ("RED LIST — ID NUMBER MATCH") than for a face
  match ("POSSIBLE FACE MATCH", with the similarity and an instruction to
  compare the photos), because one is deterministic and the other is a lead.
  Approve then requires one deliberate confirmation. It is **not** disabled: a
  guard may have been instructed to admit someone, and a face flag may be wrong.

**Files:** `supabase/red-list-migration.sql` (new),
`supabase/functions/check-red-list-face/index.ts` (new),
`admin-web/src/actions/redList.ts` (new),
`admin-web/src/lib/redListMatching.ts` (new),
`admin-web/src/components/RedListSection.tsx` (new),
`admin-web/src/actions/visitorRegistration.ts`,
`admin-web/app/(protected)/users/page.tsx`,
`src/services/RedListService.ts` (new), `src/repositories/VisitorRepository.ts`,
`src/types/VisitorRegistration.ts`, `app/(guard)/pending.tsx`.
**Migration:** `supabase/red-list-migration.sql`.

**How to test.**

1. Apply the migration and deploy the Edge Function.
2. Admin console → Users. The Red List card is in the right column under Admin
   Accounts, showing "0 listed".
3. Type part of a past visitor's name (or their ID number) in "Find a visitor".
   Pick the result → their details appear with an "Add to Red List" button.
4. Click it → a reason box appears. Try confirming with it empty: refused. Type
   a reason → the entry appears in the list below with your username and the
   timestamp.
5. Audit Logs → a "Visitor added to red list" entry. Expand it: your reason,
   the target, the timestamp.
6. **Block test.** In a private window, open `/visit` and register using the
   *same ID type and number* as the red-listed person. On submit you get
   "Please proceed to the guard on duty at the gate" and no registration is
   created. Audit Logs shows "Registration blocked — visitor is on the red
   list" with the listing's reason.
7. **Guard flag test.** Register someone *before* red-listing them (so a
   Pending row exists), then red-list that ID. Refresh the guard app's Pending
   tab → red banner with the reason. Tap Approve → confirmation dialog naming
   them and the reason; Cancel leaves them pending, "Approve anyway" admits them.
8. **Face flag test** (needs the Edge Function deployed and a red-list entry
   that had a face photo): register as the same person using a *different* ID
   number. The registration goes through, and the guard's card shows "POSSIBLE
   FACE MATCH" with a similarity percentage.
9. **Removal.** Red List card → Remove → reason required → the entry leaves the
   list, and the same ID can register again. Audit Logs shows "Visitor removed
   from red list" with before/after.

---

## Item 4 — Superadmin functions (documented, then implemented)

**Originally the answer was "there is no superadmin role."** `account_type` had
exactly three values, and the `superadmin` *username* sat on an ordinary `admin`
row with no extra permission — a break-glass login, not a tier. Every
administrator could create another administrator, block one, and reset its
password.

**The split proposed in section 5 of `docs/ROLES_AND_PERMISSIONS.md` was
approved and is now implemented.** An administrator runs the gate (guards,
visitors, the red list, reports, the audit log); only a superadmin may create an
administrator, block or unblock one, reset an administrator's password, or see
the Admin Roster at all. Nothing an administrator can do is withheld from a
superadmin — the split adds a tier, it does not divide the work.

**Which layer enforces which half**, because it is easy to overclaim:

| Function | Database | Server layer |
|---|---|---|
| Admin roster visibility | **Yes** — `profiles_select` narrowed | Yes |
| Block / unblock an admin | **Yes** — `set_admin_account_status()` RPC | Yes |
| Create an administrator | **Not possible** | **Yes, and only here** |
| Reset an administrator's password | **Not possible** | **Yes, and only here** |

The last two need the Supabase Auth Admin API (`createUser` /
`updateUserById`), which cannot be called from SQL at any privilege level, so
`requireSuperadmin()` in the Server Action is their sole enforcement point.
That is a platform property, not an omission, and it is stated plainly rather
than left to be read as "enforced in the database" across the board.

All five RLS policies that referenced `admin` were enumerated from the live
database — the core policies are not in this repo — and all five were touched:
four widened to accept `superadmin`, and `profiles_select` **narrowed**, which
is what makes the roster a real control instead of a hidden card. No RPC needed
widening: a function-source sweep found none gating on `admin`.

**The inconsistency this section used to record is resolved.** `requireAdmin()`
enforced `account_status === 'Active'` with no superuser exemption while the
login screen and protected layout had one. Now consistent in the **permissive**
direction — break-glass has to work precisely when the account was blocked
directly in the database. Ordinary administrators are still stopped by their
status, which is what keeps the console's Block button meaningful.

**Two superadmin accounts** are now seeded, held by different people: once
administrator creation sits behind this role, losing the only credential means
nobody can appoint an administrator without direct database access.
`superadmin2` reads its password from `SUPERADMIN2_PASSWORD` in the root
`.env.local`, is never printed by the seed script, and is skipped with a notice
if the variable is unset rather than created with a weak default.

**Files:** `docs/ROLES_AND_PERMISSIONS.md` (rewritten),
`admin-web/src/lib/requireAdmin.ts`, `admin-web/src/actions/accounts.ts`,
`admin-web/src/actions/adminLogin.ts`,
`admin-web/src/actions/passwordReset.ts`,
`admin-web/src/lib/syntheticAuth.ts`,
`admin-web/app/(protected)/layout.tsx`,
`admin-web/app/(protected)/users/page.tsx`,
`admin-web/src/components/AdminShell.tsx`, `scripts/seed-accounts.mjs`.
**Migrations:** `supabase/superadmin-enum-value-migration.sql` then
`supabase/superadmin-role-migration.sql` (two files — Postgres cannot use an
enum value in the transaction that adds it).

**How to test.**

1. Sign in as an **ordinary admin** (`admin01`). The Users page right column
   shows the Red List only — no Create Admin Account, no Admin Roster. The
   header badge reads "Administrator".
2. Sign in as **`superadmin`**. Both cards are back, and the badge reads
   **SUPERADMIN**.
3. As the ordinary admin, confirm the restriction is not just the UI: the
   roster returns no administrator rows to them from the database itself, and
   the block action is refused server-side. (Verified with real sessions — see
   the Verification section.)
4. Block and unblock an administrator as the superadmin, each with a reason →
   Audit Logs shows "Admin account blocked" / "unblocked" with your reason and
   an Account Status before/after.
5. Confirm a superadmin cannot block itself, cannot block a guard through that
   action, and cannot proceed with a blank reason.

---

## Item 5 — "Actor" becomes "Personnel"

**What changed.** The label on the Audit Logs tab, and the search placeholder,
which was the only other place the word appeared. This page has no table header
and no export, so there was nothing else to rename in the UI.

**The `audit_logs.actor_label` column keeps its name on purpose** — it is
written by the `log_visitor_registration_change` trigger, so renaming it means
editing that trigger and every query around it for no user-visible benefit,
which fails your own "only if low-risk" test. A comment above the row type
records this so the mismatch is not read as an oversight.

**Files:** `admin-web/app/(protected)/audit-logs/page.tsx`. **Migrations:** none.

**How to test.** Admin console → Audit Logs. Every entry reads "Personnel:
guard01". The search box reads "Search action, personnel or reason" (that
wording arrived with item 6). Search for a username — still works, because the
query still targets `actor_label`.

---

## Item 6 — Expandable audit details with the reason

**What changed.** Two nullable columns on `audit_logs`: `reason` (text, the
"why") and `details` (jsonb, the structured "what" —
`{ targetLabel, before, after, … }`). **Nothing is backfilled** — an audit
trail that rewrites its own history is worthless, so pre-existing rows keep
their nulls and the UI shows "No additional details" for them.

Before this, `audit_logs` had exactly **one** writer — the
`log_visitor_registration_change` trigger — and **no administrative action was
recorded anywhere.** Blocking a guard, resetting a password, creating an
account: none of it left a trace. `admin-web/src/lib/auditLog.ts` adds
`writeAuditLog()` on the `service_role` client (the table has no client-facing
insert policy), now called by:

| Action | Reason |
|---|---|
| Guard / admin account created | auto-generated |
| Guard / admin blocked or unblocked | **typed by the admin, required** |
| Password reset | auto-generated; never records the password |
| Own recovery email changed | auto-generated; records *that* it changed, not the address |
| Red list add / remove | **typed by the admin, required** |
| Monthly archive run off-cycle | auto-generated |
| Checkout completed without face verification | **typed by the guard, required** (item 7) |

`writeAuditLog()` deliberately **never throws**: every caller logs *after* its
action already succeeded, so propagating an insert failure would tell the admin
their action failed when it did not. The trade-off — a silent audit gap,
surfaced only in server logs — is documented in the module.

Audit Logs entries are now a chevron accordion showing reason, target,
personnel, timestamp, and a before/after change table keyed by the *union* of
both sides' fields, so a field present on only one side still appears rather
than being silently dropped. Search covers `reason` too.

Blocking/unblocking now uses a new `ReasonConfirmButton` — the confirmation
step collects the reason, validated both in the component and again
server-side (a Server Action is reachable directly over the network).

**Files:** `supabase/audit-log-details-migration.sql` (new),
`admin-web/src/lib/auditLog.ts` (new),
`admin-web/src/components/ReasonConfirmButton.tsx` (new),
`admin-web/src/lib/requireAdmin.ts`, `admin-web/src/actions/accounts.ts`,
`admin-web/src/actions/archive.ts`,
`admin-web/app/(protected)/users/page.tsx`,
`admin-web/app/(protected)/audit-logs/page.tsx`.
**Migration:** `supabase/audit-log-details-migration.sql`.

**How to test.**

1. Apply the migration, then deploy. (Deploying first breaks the Audit Logs
   page — it selects the new columns.)
2. Audit Logs → every entry now has a chevron. Expand an **old** entry → "No
   additional details".
3. Users → Block a guard. The reason box appears; empty is refused; type one.
4. Audit Logs → "Guard account blocked" at the top. Expand it: your reason, the
   target (`username (Full Name)`), Personnel, Timestamp, and a Changes table
   reading Account Status: Active → Blocked.
5. Unblock the same guard, reset a guard's password, create a guard account —
   each produces its own expandable entry.
6. Search for a word from a reason you typed → the entry is found.

---

## Item 7 — Remove Matched / Not Matched at checkout

**What those buttons did.** They recorded a manual face-match verdict.
`handleComplete` read `selectedStatus[id]` (defaulting to `Manual Review`) and
passed it to the `complete_checkout` RPC as `p_face_status`, which stored it in
`visitor_registrations.face_checkout_verification_status`. The automatic AWS
Rekognition comparison already existed and already auto-completed on a
high-confidence match — the buttons let a guard record `Matched`, or complete a
checkout outright, **without any comparison having run at all.**

**What it does now.** Checkout completes automatically on a Rekognition match,
or through one documented escalation. The card offers **Verify Face**. On a
non-match or a technical failure it shows what happened and offers **Retry Face
Verification** first, with **Complete Without Face Verification** below it —
muted and outlined, because it is the exception and should not look like the
obvious tap. That path requires a typed reason, stores `Manual Review`, and
records the reason in `audit_logs` through the new `log_checkout_override`
`SECURITY DEFINER` RPC. (The guard app cannot insert audit rows directly; that
table has no client-facing insert policy, which is why the RPC exists.)

A non-match additionally tells the guard: *"If this is not the visitor the pass
belongs to, do not complete the checkout — escalate to your supervisor."*

**`Not Matched` is never written any more** — a non-match completes nothing. The
enum value and the column stay for rows written before this change.

**Cleaned up:** `selectedStatus` state, `handleSelect`, both selector blocks and
their per-card Complete Checkout buttons, both `setSelectedStatus` seedings in
the scan/manual-lookup paths, `completeHovered`, the dead
`selector*`/`complete*`/`matchSuggestion` styles, and `FaceMatchResult`'s
`suggestion` field, which existed only to pre-select one of those buttons.

**Files:** `app/(guard)/checkout.tsx`, `src/services/FaceMatchService.ts`,
`src/services/PrototypeRegistrationStore.ts`,
`src/repositories/VisitorRepository.ts`,
`supabase/checkout-override-audit-migration.sql` (new), `CLAUDE.md`.
**Migration:** `supabase/checkout-override-audit-migration.sql`.

**How to test.**

1. Apply the migration, then build the guard APK.
2. Guard app → Checkout. Each active visitor's card has **Verify Face** and no
   Matched / Not Matched / Manual Review buttons, and no standalone Complete
   Checkout button.
3. **Happy path:** tap Verify Face, photograph the actual visitor. On a match
   the checkout completes by itself — "Face verified (NN% similarity) —
   checkout completed."
4. **Non-match path:** photograph a different person. An amber box says the face
   did not match, with the similarity and the escalation warning. Retry Face
   Verification is offered first; Complete Without Face Verification appears
   below it.
5. **Escalation:** tap Complete Without Face Verification → a dialog. Confirm
   with an empty reason: refused. Type a reason → checkout completes.
6. Admin console → Audit Logs → "Checkout completed without face verification".
   Expand: your reason, the visitor and pass number, Personnel = the guard's
   username.
7. **Camera-denied path:** deny camera permission, tap Verify Face → you are
   told verification cannot run and the override becomes available. (Without
   this, a broken camera would trap visitors on campus permanently.)

### Superseded, 14 December 2026 — facial verification moved to registration

Everything above describes a checkout that no longer exists. The panel's later
finding was that **checkout takes too long for a departing visitor**, and the
longest step in it was photographing someone the system had already
photographed. So the comparison moved to the entrance, and the exit became a
scan.

**What happens at registration now.** When a visitor submits, the selfie they
just captured is compared against the face printed on the ID photo captured one
step earlier — AWS Rekognition `CompareFaces`, through the rewritten
`compare-faces` edge function, called from `submitVisitorRegistration`. At or
above the threshold the row stores `face_verification_status = 'Matched'`; a
low score, no detectable face on the ID, an AWS error, or a rate limit all
store `'Ready for Guard Review'`. The similarity is stored either way, in the
new `id_face_match_score` column. **A registration is never rejected for this
result** — it fails open to guard review, like every other face check in the
flow.

**The threshold is 90, not 99 and not 80.** AWS recommends 99% where a facial
comparison is the automated and *final* decision. This one is neither: a guard
still compares both photos on the Pending card and approval remains theirs, so
99 would mark nearly every laminated, years-old ID portrait photographed
through glare as "low match" and make the field meaningless. 90 sits
deliberately above the 80 general-purpose default used by the duplicate check —
where a false positive *blocks* a legitimate visitor, so the bar belongs at
Rekognition's "same person" floor — and leaves headroom for the degraded
quality of a photo-of-a-photo, while staying high enough that a guard should
not discount a "matched" badge. Overridable per deployment through the
`ID_FACE_MATCH_THRESHOLD` Edge Function secret.

**The guard's Pending card** now states the result next to the two photos it
already showed: *Face matches ID — 97%* in emerald, or *Low match — 62% —
compare photos* / *Not verified — compare photos* in amber. The raw
"Face Status: Ready for Guard Review" line is gone; it said less in more words.

**The guard's Checkout screen** is scan → look → one button. The spotlight card
shows the visitor's name, pass number, and **the registered selfie large on
screen** (320 pt tall, sized to be compared at arm's length), above the
question "Does this photo match the person in front of you?" and a small badge
reading *Face matched ID at registration — 97%* or *Verified by guard at
approval*. Then one **Complete Checkout** button. The audit row is unchanged —
it comes from the trigger on `visitor_registrations`, which `complete_checkout`
still fires.

**Submit did not get slower.** The ID-vs-selfie comparison is the fourth
AWS-backed check `submitVisitorRegistration` runs, and run sequentially the
four cost the sum of four round trips. They are independent of one another, so
they now run under one `Promise.allSettled` — `allSettled` rather than `all`
because each helper already returns its own fail-open default, and `all` would
turn an unforeseen throw in any one of them into a failed submit. Measured
against the live functions with a real photo in both buckets, three rounds:

| | median |
|---|---|
| four checks sequentially | **2,703 ms** |
| four checks concurrently | **814 ms** |
| the three checks that existed before, sequentially | ~1,576 ms |

So adding facial verification to the submit path cost **−762 ms**: the submit
is now faster than it was *before* the new check existed. Caveats, stated
because the number will be quoted — measured from one developer machine with a
756 KB photo containing no face, so Rekognition decoded and ran but the
comparison returned early, and `check-duplicate-face` had one open registration
to fan out against where a busy day gives it more. Both make the real gap
wider, not narrower.

**Kept, not dropped** — the decisions behind the schema:

- **`face_checkout_verification_status` and its enum stay.** Rows written
  before this change carry real checkout-time verdicts, and
  `log_visitor_registration_change` reads the column. **New checkouts write
  NULL**: no automated comparison runs at checkout, so recording `Matched`
  would assert a check that never happened. Nothing in the schema needed
  changing for that — `complete_checkout` already accepts a NULL
  `p_face_status`, and the audit trigger's `case` already falls through to
  *"Checkout completed by the guard on duty."* for a NULL, which is now exactly
  what occurred. `'Not Matched'` and `'Manual Review'` join `'Matched'` as
  values that are read but never written.
- **`log_checkout_override` stays, with its EXECUTE grant revoked.** The audit
  rows it already wrote remain readable, and dropping/recreating a
  `SECURITY DEFINER` function is more risk than leaving one in place — but an
  unused `SECURITY DEFINER` RPC that any guard session can still invoke is a
  way to write an audit row describing an event that can no longer occur, so
  `authenticated` was revoked. Re-granting is one statement if this design is
  ever reversed.
- **Admin-web needed no null-handling changes.** Every surface was checked: the
  Visitors page and its CSV export do not select the column at all, the
  Dashboard and Reports only aggregate counts, and the monthly archive CSV maps
  a null to an empty cell (`?? ""`) — an empty field, never the string "null",
  with the column count driven by one shared array so nothing can shift.

**Removed:** `src/services/FaceMatchService.ts` (whole file), the live
`CameraView` for faces and its permission handling, `openLiveCapture`,
`captureLivePhoto`, `renderFaceMatchControls`, the override modal and its
reason input, the `attemptState` / `matchScores` / `matchReasons` /
`liveCaptureFor` / `matchingFor` / `liveCameraReady` state, and the
`logCheckoutOverride` wrappers in `VisitorRepository.ts` and
`PrototypeRegistrationStore.ts`. `expo-camera` stays — the QR scanner still
needs it.

**Files:** `supabase/functions/compare-faces/index.ts` (rewritten),
`supabase/functions/monthly-archive/index.ts`,
`supabase/registration-face-match-migration.sql` (new),
`admin-web/src/actions/visitorRegistration.ts`,
`admin-web/src/lib/visitorRegistrationConstants.ts`,
`admin-web/app/visit/(register)/page.tsx`,
`admin-web/app/visit/(register)/face/page.tsx`,
`admin-web/app/visit/status/page.tsx`, `app/(guard)/checkout.tsx`,
`app/(guard)/pending.tsx`, `src/types/VisitorRegistration.ts`,
`src/repositories/VisitorRepository.ts`,
`src/services/PrototypeRegistrationStore.ts`, `CLAUDE.md`.

**How to test.**

1. Apply `supabase/registration-face-match-migration.sql`, redeploy
   `compare-faces`, and build the guard APK — the APK is not optional, see the
   warning in the deployment-order section.
2. Register at `/visit` using your own ID. On the face step the panel says you
   only do this once. Submit.
3. Guard app → Pending. The card reads **Face matches ID — NN%** under the two
   photos. Approve.
4. **Low-match path:** register again using an ID that is not yours (a
   colleague's, with permission). The card reads **Low match — NN% — compare
   photos** in amber and still approves normally — confirm nothing was
   auto-rejected.
5. **Fail-open path:** photograph an ID with no readable portrait (a plain
   card). The card reads **Not verified — compare photos** with no score, and
   is still approvable.
6. Guard app → Checkout. Scan the pass: name, pass number, and a large selfie,
   then one **Complete Checkout** button. No camera opens, and there is no
   Verify Face, Retry, or Complete Without Face Verification anywhere.
7. Admin console → Audit Logs → the checkout rows read *"Checkout completed by
   the guard on duty."*, and **Face Checkout Verification** shows `-`.
8. Confirm `select id_face_match_score, face_verification_status from
   visitor_registrations order by created_at desc limit 5` matches what the
   Pending cards showed.

---

## Item 8 — ID number format per ID type

**What changed.** One shared config, `admin-web/src/lib/idNumberFormats.ts`,
replaces the single catch-all regex that was applied to all 19 ID types. It is
used on the Details step, re-used server-side in `submitVisitorRegistration`,
and mirrored in SQL as `public.is_valid_id_number()`.

**Formats verified against official sources (December 2026) — and three of the
proposed ones were wrong:**

| ID type | Enforced format | Source |
|---|---|---|
| PhilID / ePhilID | 16 digits (PhilSys Card Number) | [philsys.gov.ph](https://philsys.gov.ph/psa-bsp-promote-philid-card-security-and-verification-features/), [Wikipedia](https://en.wikipedia.org/wiki/Philippine_national_identity_card) |
| Driver's License | 1 letter + 10 digits (`N01-23-456789`) | [Top Gear PH LTO guide](https://www.topgear.com.ph/features/feature-articles/lto-drivers-license-explainer-a4682-20230731-lfrm) |
| Philippine Passport | letter + 7 digits, optional trailing letter, or 2 letters + 7 digits | [Wikipedia](https://en.wikipedia.org/wiki/Philippine_passport), [frankieone](https://docs.frankieone.com/docs/phi-passport) |
| UMID (CRN) | 12 digits (`####-#######-#`) | [Tech Pilipinas](https://techpilipinas.com/sss-crn-number/), [Wikipedia](https://en.wikipedia.org/wiki/Unified_Multi-Purpose_ID) |
| SSS | 10 digits (`##-#######-#`) | [FilipiKnow](https://filipiknow.net/sss-number/) |
| PhilHealth (PIN) | 12 digits, official 2-9-1 grouping | [PhilHealth claim form guidelines (PDF)](https://www.philhealth.gov.ph/downloads/claim/PhilHealth_ClaimForm1_Guidelines.pdf) |
| TIN | 9 digits, or 12 / 14 with branch code | [BIR RMO 23-91](https://elibrary.judiciary.gov.ph/thebookshelf/showdocs/10/49676), [ORUS](https://orus.ph/tin-format/) |
| PRC | 7 digits (Registration No.) | [FilipiKnow](https://filipiknow.net/prc-verification/comment-page-1/) |
| Pag-IBIG (MID) | 12 digits (`1234-5678-9012`) | [Pag-IBIG MDF form (PDF)](https://docs.congress.hrep.online/download/admin/20250904/PFF039_MembersDataForm_V12.pdf), [Sulat.ph](https://sulat.ph/benefits/pag-ibig/mid-number) |
| GSIS (BP number) | 11 digits | [Sulat.ph](https://sulat.ph/benefits/pag-ibig/mid-number) |

**Corrections to the brief:**

1. **Passport is not always letter + 7 digits + letter.** The plain 8-character
   form (`P1234567`) is the standard documented one, so requiring the trailing
   letter would have **rejected valid passports at the gate**. All three forms
   are accepted.
2. **TIN is a 9-digit core**, not "9–12 digits" generally. 12 and 14 arise only
   from an appended 3- or 5-digit branch code, so 10 and 11 digits are *not*
   valid TINs.
3. **"Student ID" is not one of this system's ID types at all** (see
   `ID_TYPE_OPTIONS`), so nothing was added for it. Say the word if you want it
   added — NEU student numbers would need their own format.

**Left permissive on purpose** (no public standard could be verified): Postal
ID, Voter's ID, Senior Citizen ID, PWD ID, Barangay ID, QC ID, Company /
Employee ID, Other Government-Issued ID, Other. Turning a legitimate visitor
away at a physical gate is worse than storing a malformed number a guard sees
on the ID photo anyway.

**Normalization and OCR repair.** Validation runs against a normalized value
(separators stripped, uppercased), so typing `12 345678901 2` instead of
`12-345678901-2` is never an error. OCR repair is **position-aware**: each
format is described as a shape of digit/letter slots, and a confusable
character (`O`↔`0`, `I`↔`1`, `S`↔`5`, `B`↔`8`, …) is only rewritten where that
slot expects the other class. So `O` becomes `0` inside an all-digit PhilID,
but a driver's licence keeps its leading letter, and a `0` read where a
passport expects a letter becomes `O` rather than the reverse. If no single
correction makes the value valid it is pre-filled exactly as read, for the
visitor to fix — **nothing is auto-submitted, and Continue stays blocked while
the field is invalid.** Changing the ID type re-validates the number
immediately.

**Files:** `admin-web/src/lib/idNumberFormats.ts` (new),
`supabase/id-number-format-migration.sql` (new),
`admin-web/app/visit/(register)/details/page.tsx`,
`admin-web/src/components/VisitShell.tsx`,
`admin-web/src/actions/visitorRegistration.ts`,
`admin-web/src/lib/idFieldExtraction.ts`.
**Migration:** `supabase/id-number-format-migration.sql`.

**How to test.**

1. `/visit` → ID photo → Details.
2. Pick **PhilHealth ID**. The placeholder becomes `12-123456789-1` and a
   numeric keypad appears on a phone. Type `123` → Continue is blocked, the
   field turns red, and it says "A PhilHealth number is 12 digits."
3. Type `12-123456789-1` → accepted. Retype it as `12 123456789 1` → still
   accepted (separators are normalized).
4. Without changing the number, switch the ID type to **SSS ID** → the error
   appears *immediately*, saying 10 digits, rather than waiting for Continue.
5. Pick **Philippine Passport** and try `P1234567` (accepted), `P1234567A`
   (accepted), `12345678` (rejected).
6. Pick **TIN ID** and try `123-456-789` (accepted), `123-456-789-000`
   (accepted), `1234567890` (rejected — 10 digits is not a TIN).
7. Pick **Barangay ID** and type `BRGY-2026-0041` → accepted (permissive type).
8. **Server-side check:** the same validation runs in
   `submitVisitorRegistration`, so bypassing the browser cannot store an
   invalid number. The DB constraint is the third layer.
9. **OCR:** photograph an ID whose number Textract misreads (an `O` for a `0`
   is the common one). The pre-filled value should already be corrected.

Verified with 49 assertions covering each format's accept/reject boundaries and
the OCR repair rules.

---

## Verification — 13 December 2026

Everything that was blocked on database access is done. The four original
blockers are resolved; what remains needs a browser or a phone, and is listed
explicitly at the end.

All test data created during this sweep is named with a **`TEST-REV`** prefix so
it can be found and removed — see "TEST-REV data to clean up" below.

### Resolved: the four things the previous revision could not do

**1. Guard mobile app IP restriction — tested, and built.**
The question was whether `current_setting('request.headers', true)` actually
exposes the caller's address to SQL, and the instruction was to verify rather
than assume. Verified over PostgREST (not through the MCP SQL path, which would
have proved nothing). It does — and the test changed the design:

| Header | Result |
|---|---|
| `cf-connecting-ip` | **Trustworthy.** A client that sends its own is rejected by Cloudflare with HTTP 403 (`error code: 1000`) before the request reaches Postgres. |
| `sb-forwarded-for` | **Trustworthy.** A client-supplied value is stripped and replaced with the real address. |
| `x-forwarded-for` | **Partly attacker-controlled.** A client value is *prepended* and the real address *appended*. |

Sending `X-Forwarded-For: 10.0.0.1` arrived as `10.0.0.1,<real ip>`; a forged
chain arrived as `1.1.1.1, 2.2.2.2, 3.3.3.3,<real ip>`. **The conventional way
to read that header is "first element is the client", and doing that here would
have produced a gate anyone outside NEU could walk through by sending one extra
header containing a campus address.** `client_ip()` therefore prefers
`cf-connecting-ip`, then `sb-forwarded-for`, and falls back only to the **last**
element of `x-forwarded-for`.

Built as `supabase/guard-login-network-gate-migration.sql`, **shipped off**.
Verified live: off → normal login; on with the caller outside the range →
`network`; all four spoof variants still refused; and a network refusal does not
touch the lockout counters, so an off-network guard retrying cannot lock the
account for an on-campus colleague. `app/guard-login.tsx` handles the new
`network` status explicitly — without that it would have fallen through to
"Invalid guard username or password" and told a guard standing on campus with
correct credentials the wrong thing.

**Scope limit, stated plainly:** this gates the guard *application's* login
path. It does **not** network-restrict Supabase Auth — someone with valid guard
credentials calling GoTrue's token endpoint directly, skipping this RPC, still
obtains a session. `docs/INTRANET_SETUP.md` §6.2 already says the data layer is
identity-restricted rather than network-restricted, and this does not change
that. Extending `client_ip()` into `approve_visitor` / `reject_visitor` /
`complete_checkout` is what would make it a real data-layer boundary; that is
deliberately not done, because it would also refuse a guard whose shift
straddles a network change, and it is a decision to take on purpose.

**2. Audit trigger enrichment — done.** The live source was read and backed up
verbatim to `supabase/backup/log_visitor_registration_change.before.sql`
*before* anything changed. Reading it showed two gaps beyond the missing
`reason`/`details`:

- The trigger was **`AFTER UPDATE` only**, so the initial registration was never
  audited at all. There was a row *missing*, not a row to enrich. It is now
  bound to `AFTER INSERT OR UPDATE`, and the INSERT branch never touches `old`
  (PL/pgSQL raises "record old is not assigned yet" otherwise — which is exactly
  why the old function could never have been bound to INSERT).
- The actor chain was `username → email → 'system'`, and an anonymous visitor
  session has neither, so **a visitor's own submission would have been
  attributed to `'system'`, indistinguishable from pg_cron.** Visitors now read
  `visitor (self-registered)`.

`actor_label = 'system'` is preserved for pg_cron, checked first, before any
profile lookup. Verified live across all five branches with TEST-REV rows:
submission, approval, rejection-with-a-typed-reason, rejection-with-no-reason
(falls back cleanly), and checkout. A real guard session produced
`actor_label = test-rev-guard`, confirming actor resolution end to end.

One behaviour deliberately **not** changed: a checkout still writes **two** rows,
because `complete_checkout` moves `registration_status` and `checkout_status` in
the same UPDATE. Collapsing them would rewrite an action vocabulary 58 existing
rows already use; they now carry different details, so they read as two facets
of one event rather than a duplicate.

**3. Migrations and Edge Function — applied and deployed.** See the deployment
section at the top.

**4. ESLint — still not configured.** Unchanged, and still the one substitution:
`npx tsc --noEmit` plus `npm run build` after every change. Both pass on every
commit here, and the guard app's `npx tsc --noEmit` passes too. `npm run lint`
still drops into an interactive configuration prompt and cannot complete
non-interactively.

### What was actually exercised against the live database

| Area | Result |
|---|---|
| Item 6 — trigger enrichment, all five branches | **PASS** (live, TEST-REV rows) |
| Item 6 — no backfill of pre-existing rows | **PASS** — 0 of 58 rows touched |
| Item 7 — `log_checkout_override` grants and role guard | **PASS** |
| Item 8 — `is_valid_id_number()` boundaries | **PASS** — 14 assertions from the item 8 list |
| Item 8 — **TS ↔ SQL mirror agreement** | **PASS** — all **304** (type, value) pairs agree |
| Item 8 — `validateIdNumber()` + message text + OCR repair | **PASS** — 25 assertions |
| Item 3 — red list invisible to a visitor | **PASS** — with a row present: `Content-Range: */0`, insert `42501` |
| Item 3 — ID normalization, all three copies agree | **PASS** |
| Item 1 — IP allowlist, every branch | **PASS** — 12 cases |
| Gate hours (7:00 AM–5:59 PM Manila) | **PASS** — 10 cases |
| Superadmin split — RLS and RPC enforcement | **PASS** — see below |
| A blocked guard against every state RPC | **PASS** — all four refuse |

**Item 8's most valuable result is the mirror check.** "Decisions to
double-check" #14 warns that the ID rule now lives in three places and that
drift would silently break enforcement. All 304 combinations of the 19 ID types
and 16 probe values were evaluated in TypeScript and in SQL and compared
position by position: **identical**. `normalizeIdNumber()` in TypeScript also
agrees with the `id_number_normalized` generated column.

**Item 1 was verified branch by branch** against a dev server, simulating the
client address the way the platform supplies it:

| Case | Result |
|---|---|
| `scope=off` (default) | everything open |
| `scope=admin`, caller outside range | `/login` 403 block page, `/visit` **open**, `/privacy` open |
| `scope=admin`, caller inside range (IPv4 and IPv6) | `/login` 200 |
| `scope=all`, caller outside range | `/visit` 403 as well; `/privacy` still open |
| `scope=admin`, ranges unparseable | **fails open** — `/login` 200 |
| no client-IP header at all | **fails closed** — 403 |
| block page prints the viewer's IP | confirmed |

**Superadmin split, verified with real sessions rather than through the UI:**

| Case | Result |
|---|---|
| Regular admin reads `profiles` where `account_type = 'superadmin'` | **0 rows** |
| Regular admin reads other administrators | **only their own row** (see note) |
| Regular admin reads guards / audit logs / red list / registrations | still works |
| Superadmin reads the full admin roster | works |
| Regular admin calls `set_admin_account_status` | refused |
| Superadmin blocks and unblocks an admin | works, with correct before/after audit rows |
| Superadmin targets itself / a guard / sends a blank reason | each refused with its own message |

Note: a regular administrator *does* still see **their own** row in a
`account_type = 'admin'` query, via the `id = auth.uid()` clause. That is
unavoidable and required — `requireAdmin()`, `getOwnAccount()` and the protected
layout all read the caller's own row. They cannot see any *other* administrator,
nor any superadmin.

### Two documentation corrections found while testing

1. **Item 1's "How to test" step 4 does not work as written.** It says that to
   browse locally with the scope on you can add loopback to the ranges
   (`127.0.0.1/32,::1/128`). You cannot: a direct local request carries neither
   `x-real-ip` nor `x-forwarded-for`, so `getClientIp()` returns `null` and
   `evaluateRequestAccess()` fails closed **before** the ranges are consulted —
   no range list can help. Either send an `x-real-ip` header, or leave the scope
   `off` locally, which is what the code comment itself recommends.
2. **A first request to a blocked path returns 404 in `next dev`, then 403
   thereafter.** The 403 is produced by rewriting to `/access-restricted`, and
   in dev that route is compiled on first use. Dev-only; a production build
   prebuilds every route. Warm the path once before testing, or test against a
   build.

### Still needs you — browser or phone

The Chrome extension was not connected in this session, so **no UI was clicked
through.** Everything above is HTTP-level, SQL-level, or module-level. These
remain:

| Item | What is left | Why |
|---|---|---|
| 2 | The three on-screen notices render | Strings confirmed in source (`/visit` consent panel, `/visit/status` line, guard card "Do not collect the visitor's ID — they keep it") but not seen rendered |
| 3 | Red List card UI, search, add/remove flow (steps 2–5, 9) | Admin console UI |
| 3 | Guard-side red banner and the approve confirmation (steps 7–8) | **Guard APK** |
| 5 | "Personnel" label and the search placeholder | Admin console UI |
| 6 | The chevron accordion, and block-a-guard-with-a-reason (steps 2–6) | Admin console UI |
| 7 | The whole checkout list | **Guard APK + a real camera** |
| 8 | The Details step UI (steps 1–7, 9) | Visitor flow UI |
| 1 | Step 5, the live Vercel defense demo | Your Vercel project |

**A practical blocker for the visitor-flow tests:** registration is only open
7:00 AM–5:59 PM Manila, and this sweep ran at 22:16 Manila, so `/visit` shows
the "come back at 7:00 AM" screen. Item 8's UI test, item 3's block test
(step 6) and item 2's consent panel **cannot be exercised outside those hours**
unless `GATE_CLOSE_HOUR` is temporarily raised locally. Test them during the
day, or raise the constant in a local-only edit.

### Also fixed during this sweep

**A blocked guard could still reject visitor registrations.**
`reject_visitor(uuid, text)` — the overload the guard app calls — checked the
caller's role but not `account_status`, while `approve_visitor`,
`complete_checkout` and `log_checkout_override` all check both. Blocking is the
only lever admin-web has over a guard account, so blocking a guard stopped them
approving but not rejecting. Fixed, and two unused functions that reached the
same write with weaker guards were dropped:
`reject_visitor(uuid)` and `reject_visitor_with_reason(uuid, text)`, neither
called from anywhere in either app or the Edge Functions. Verified live: a
blocked TEST-REV guard is refused by all four RPCs, and after unblocking the
same session rejects normally.

Audited and left alone: `request_checkout(uuid)` has no role check but
constrains its UPDATE to `visitor_user_id = auth.uid()`, so a caller can only
move their own row; `expire_stale_pending_registrations()` has no role check but
EXECUTE is held only by `postgres` and `service_role`, so pg_cron is its only
caller.

**Noted, not changed:** `syncAuthBan()` in `admin-web/src/actions/accounts.ts`
is **dead code** — it is defined, documented as the thing that stops an
already-signed-in session from refreshing its token, and **never called**.
Blocking an account therefore only stops *new* logins; an existing session keeps
working until its refresh token expires. Pre-existing, and unrelated to the
superadmin split, so it was left alone rather than quietly changing what
"Blocked" means. Worth a decision of its own.

### TEST-REV data to clean up

All created deliberately, all prefixed so you can find them. None of it is
needed any more.

```sql
-- what was created
select id, full_name, registration_status, created_at
from public.visitor_registrations where full_name like 'TEST-REV%';

select id, full_name, username, account_type, account_status
from public.profiles where username like 'test-rev%';

select id, full_name, id_number, reason
from public.visitor_red_list where full_name like 'TEST-REV%';
```

- `visitor_registrations`: 4 rows named `TEST-REV …`
- `visitor_red_list`: 1 entry, `TEST-REV Red List Person`
- `profiles` / `auth.users`: `test-rev-guard`, `test-rev-admin`,
  `test-rev-superadmin`
- `audit_logs`: the rows those actions produced. **Leave these.** Deleting audit
  rows to tidy up is exactly what the table exists to prevent, and they are
  harmless.

Deleting the registrations and the red-list entry is safe. The three accounts
are real `auth.users` rows, so remove them through the Supabase dashboard (Auth
→ Users) or the Admin API rather than by deleting the profile row, which would
leave an orphaned login.

---

## Decisions to double-check

1. **Red list matches on the normalized ID number alone**, not `id_type` +
   `id_number` as the brief proposed. The list is about a person, and also
   requiring the type label to match is a trivial bypass — pick "Other
   Government-Issued ID" instead of "Postal ID" for the same card and the match
   evaporates. Tell me if you want the stricter-looking (but weaker) pairing.
2. **Red list enforcement fails closed; the face checks fail open.** Deliberate
   asymmetry: one indexed local-table lookup is not a plausible outage, so a
   failure there is more likely a bug, and admitting a barred visitor is worse
   than sending a legitimate one to the guard. AWS is a real external
   dependency, so the face checks keep the existing fail-open posture.
3. **A guard can still approve a red-listed visitor** after one confirmation.
   Not hard-blocked, per your answer to (D).
4. **The visitor never learns why they were blocked** — only "proceed to the
   guard on duty". The guard sees the reason.
5. **The Red List card shows ID numbers in the admin console.** The Visitors
   page deliberately keeps ID fields off the wire; this feature cannot work
   without them, since the ID number is the match key. Admins only.
6. **Red-list entries store a copy of the face photo** under a `red-list/`
   prefix in the existing `visitor-faces` bucket, because `monthly-archive`
   deletes the storage objects of the rows it purges — a reference to the
   original path would dangle after the first archive run.
7. ~~**`Not Matched` is never written any more.**~~ Superseded 14 Dec: *no*
   checkout face status is written any more — new checkouts store NULL, since
   no comparison runs at checkout. All three enum values are now read-only
   history. If you need any of them for reporting continuity, say so.
8. ~~**The checkout escalation exists at all.**~~ Superseded 14 Dec: there is
   no checkout-time comparison left to fail, so the escalation was removed and
   `log_checkout_override`'s EXECUTE grant revoked. The concern it answered —
   a visitor trapped as permanently `Active` by a camera or AWS fault — cannot
   arise now, because completing a checkout no longer depends on either.
9. **`/privacy` stays public in every allowlist scope** (Play Store needs it).
10. **The visitor flow stays public in `admin` scope** — the whole point of
    having a scope switch.
11. **The ID-number DB constraint is `NOT VALID`**, so existing rows are never
    re-checked. Do not run `VALIDATE CONSTRAINT` later: it would fail, and
    succeeding would mean invalidating historical records.
12. **`audit_logs.actor_label` keeps its column name** (UI label only, per your
    item 5 answer).
13. **`writeAuditLog()` never throws**, so an audit write failure is silent to
    the user and visible only in server logs.
14. **The borrowed-pass gap is accepted, not closed.** With no biometric
    sample taken at the exit, a pass handed to someone else is caught only by
    the guard comparing the on-screen photo. Mitigated by same-day expiry and
    the retained record, not eliminated — stated as a limitation in the
    paper-ready text rather than papered over.
15. **The ID normalization rule now exists in three places** — a generated
    column, and one helper per npm project (the two share no code). Each
    carries a comment saying so. If they drift, a red-listed visitor silently
    stops matching. Same hazard for the TS/SQL ID-format pair.

---

# Paper-ready text

## Intranet-only deployment

> NEU PASS restricts network access to the New Era University network through
> request-level IP allowlisting implemented in the Next.js middleware layer of
> the web application. Every inbound request is evaluated before session
> handling occurs: the client address is resolved from the platform-supplied
> forwarding headers and matched against a configured set of CIDR ranges
> representing the university's public egress addresses. Requests originating
> outside those ranges receive an HTTP 403 response rendering an "Access
> restricted to the NEU network" notice. The restriction is configuration-driven
> and supports three scopes — disabled, administrative console only, or console
> and visitor flow — so that it can be disabled for development and widened
> once the university provisions visitor Wi-Fi at the gates. The default
> production scope restricts the administrative console while leaving the
> visitor registration flow publicly reachable, because walk-up visitors
> register from personal mobile devices on cellular networks and would
> otherwise be unable to register at all.
>
> The researchers note the following limitations explicitly. First, the guard
> mobile application communicates directly with the Supabase backend and does
> not traverse the web application's middleware, so the allowlist does not
> constrain it. Second, the Supabase REST, authentication, and storage endpoints
> are publicly addressable by design, and the platform's network-restriction
> facility governs the database port rather than the API gateway; consequently
> the data layer cannot be restricted by network origin on the current
> deployment tier. That surface is instead protected by identity-based controls:
> Row Level Security on every table, privileged transitions exposed only as
> role-checking stored procedures, private storage buckets accessed through
> short-lived signed URLs, and database-backed login attempt lockouts. The
> accurate characterisation is therefore that the administrative console is
> network-restricted while the data layer is identity-restricted; these are
> complementary controls, and neither substitutes for the other. Edge-level
> enforcement through the hosting provider's web application firewall is
> recommended as a defence-in-depth addition, since such rules reject requests
> before application code is invoked.

## Removal of the ID surrender requirement

> Under the university's previous manual gate procedure, visitors surrendered a
> government-issued or school identification card to the guard on duty for the
> duration of their visit, reclaiming it on exit. The card functioned as
> collateral assuring the visitor's return to the gate. NEU PASS removes this
> requirement: visitors retain custody of their identification throughout the
> visit. The identification document is photographed at registration so that
> its printed fields can be extracted by optical character recognition and
> verified by the visitor, and so that the document can be compared against the
> visitor's captured facial image; it is never collected. Automated facial
> verification at registration — the visitor's facial image compared against the
> portrait printed on that document — together with a pass that expires the same
> day, replaces physical custody of the card as the mechanism assuring that the
> individual exiting is the individual who entered.
>
> This change also removes a data-protection exposure and an operational
> liability inherent in the previous process — the accumulation of unsecured
> identification documents at the guard post, and the university's
> responsibility for their loss or misuse — while providing a stronger
> assurance of identity than visual inspection of a surrendered card afforded.
> Because the policy change inverts a long-standing expectation, the system
> states it explicitly at three points in the workflow: on the privacy consent
> screen, on the issued visitor pass, and on the guard's approval screen.

## Facial verification at registration

> NEU PASS performs facial verification once, at registration, rather than at
> checkout. When a visitor submits the registration form, the facial image they
> have just captured is compared against the portrait printed on the
> identification document photographed one step earlier, using the AWS
> Rekognition CompareFaces operation invoked from a server-side function; the
> resulting similarity score is stored on the registration record. A score at or
> above the configured threshold records the registration as facially verified;
> a score below it, an absence of any detectable face on the identification
> document, a service error, or an exhausted request quota all record the
> registration as awaiting guard review, carrying whatever score was obtained.
> No outcome rejects a registration. The comparison is advisory in the same
> sense as the red list's facial matching: the guard on duty is shown both
> photographs and the stated result at the point of approval, and the decision
> to admit remains theirs.
>
> The threshold is set at 90 rather than at the 99 the vendor recommends for
> identity verification, and the researchers state the reasoning because the
> figure invites challenge. The vendor's recommendation addresses comparisons
> that are automated and final. This comparison is neither: it precedes a human
> approval decision in which both photographs are displayed, and its only
> consequence is which of two advisories the guard reads. A threshold of 99
> applied to a small, frequently years-old portrait photographed through a
> laminated surface under gate lighting would classify the great majority of
> legitimate registrations as unverified, rendering the indicator
> uninformative. The threshold is nevertheless set above the 80 used for
> duplicate-registration detection, where a false positive prevents a
> legitimate visitor from registering at all and the bar therefore belongs at
> the vendor's general-purpose "same person" floor. The value is configurable
> per deployment without redeployment of application code.
>
> Checkout accordingly consists of scanning the visitor pass — or locating the
> visitor by name or pass number where a device cannot read the code — and
> confirming the departure against the facial image captured at registration,
> which the guard application displays at a size intended for comparison at
> arm's length. The preceding design captured a second facial image at the exit
> and compared it against the first; this was removed because it lengthened the
> interaction at the gate, which is where visitors queue, in order to repeat a
> comparison already performed at the entrance, where the visitor is in any case
> stationary and completing a form.
>
> The researchers state the residual limitation plainly. Because no biometric
> sample is captured at the exit, the system cannot by itself detect a visitor
> pass presented by someone other than the person to whom it was issued — a pass
> transferred to a second individual, whether to obscure a departure or to
> permit a re-entry. Three properties constrain the exposure rather than
> eliminate it. First, the guard is shown the registered facial image at
> checkout and is instructed to compare it against the person presenting the
> pass, so the check is relocated to human judgement rather than withdrawn.
> Second, every pass expires at a fixed hour on the day it is issued — 5:00 PM
> or 6:00 PM depending on the purpose of the visit — so a transferred pass has a
> lifetime of hours rather than days, and an expired pass is both marked as such
> on the guard's screen and refused by the scanner. Third, the registration
> record retains the facial image, the identification document image, the
> similarity score, and a complete audit trail of every status transition, so a
> transfer that succeeds at the moment of exit remains reconstructible
> afterwards. An exit-side biometric check would close this gap directly, and
> the researchers regard its omission as a deliberate trade of a residual and
> auditable identification risk against a measurable reduction in queueing at a
> single-lane pedestrian gate, rather than as an oversight.

## Red list

> NEU PASS implements a red list permitting authorised administrators to bar
> specified individuals from entry. Each entry records the individual's name,
> identification type and number, a mandatory written justification, the
> administrator who created it, and the timestamp. Entries are never deleted;
> lifting a listing records the removal timestamp, the administrator
> responsible, and a mandatory removal justification, so that both the original
> decision and its reversal remain auditable. Both operations write audit log
> entries carrying their respective justifications.
>
> Access to the red list is governed by Row Level Security: administrators may
> create and lift entries, guards hold read-only access so that a flagged
> visitor is identifiable at the point of approval, and visitors hold no access
> whatsoever — the existence of the list, and of any individual's inclusion in
> it, is not disclosed to them.
>
> Enforcement operates at two levels with deliberately different consequences.
> Identification-based matching is deterministic and blocking: at registration
> the submitted identification number is normalised and compared against active
> entries, and a match prevents the registration from being created. Matching
> keys on the identification number independent of the stated document type,
> since requiring both to correspond would permit circumvention by selecting a
> different document-type label for the same physical card. A barred visitor
> receives only an instruction to approach the guard on duty; no information
> about the listing or its justification is disclosed, and the attempt is
> recorded in the audit log. Facial matching is probabilistic and advisory: the
> registrant's facial image is compared against the stored image of each active
> entry using AWS Rekognition, and a match is recorded on the registration and
> surfaced to the guard as a prominent warning rather than enforced as an
> automatic refusal. This distinction is intentional — a false positive in
> facial comparison must not by itself deny a legitimate visitor entry, so
> adjudication of facial matches remains with the guard, who is shown the
> similarity score and instructed to compare the stored photographs before
> deciding. The facial comparison is bypassed entirely when no active entry
> holds a stored facial image, so an empty red list incurs no processing cost.

## Roles and superadmin functions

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
> for example, hold no direct write permission on the visitor registration
> table at all — they can only effect the specific transitions the stored
> procedures allow.
>
> The system separates operation of the gate from control of the accounts that
> operate it. An administrator manages guard accounts, visitor records, the red
> list, reporting, and the audit log. A superadmin additionally holds exclusive
> authority over administrator accounts: only a superadmin may create an
> administrator, suspend or restore one, reset an administrator's credentials,
> or view the administrator roster at all. No function available to an
> administrator is withheld from a superadmin; the distinction adds a tier of
> authority over account provisioning rather than partitioning the workload.
> Two superadmin accounts are provisioned to separate holders, because once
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

## Audit logging

> NEU PASS maintains an append-only audit log in the `audit_logs` table. No
> client-facing insert policy exists on the table; entries are written only by
> a database trigger on the visitor registration table and by server-side code
> operating under the service role, so the trail cannot be suppressed by a
> client defect or by a user acting directly against the API.
>
> The revised schema records, for each entry, the action performed, the
> personnel responsible, the affected record, the timestamp, a written reason,
> and a structured detail object capturing the relevant values before and after
> the change. Reasons are mandatory and supplied by the operator for decisions
> involving judgement — suspending or restoring a guard or administrator
> account, adding an individual to or removing them from the red list, and
> completing a visitor checkout without successful facial verification — and
> are generated automatically for operations where no discretionary judgement
> is exercised, such as credential resets, for which the credential itself is
> never recorded. The administrative interface presents each entry as an
> expandable record disclosing its reason, target, responsible personnel,
> timestamp, and before-and-after values, and the log is searchable by action,
> personnel, and reason. Entries predating the schema revision are displayed as
> carrying no additional detail rather than being retroactively populated, as
> an audit trail that revises its own history has no evidentiary value.
>
> The interface designates the responsible party as "Personnel" throughout, in
> place of the previous "Actor" terminology.
