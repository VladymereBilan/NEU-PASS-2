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
| 7 | Remove Matched / Not Matched at checkout | `Item 7: remove the Matched / Not Matched selector…` |
| 8 | ID number format per ID type | `Item 8: validate the ID number against the selected ID type's real format` |

---

## ⚠ Read this first — deployment order

Four migrations and one Edge Function must be applied **before** the code that
uses them. I could not apply them myself (see "What I could not do"), so this
is on you, in this order:

1. `supabase/audit-log-details-migration.sql` — adds `audit_logs.reason` and
   `audit_logs.details`. **The Audit Logs page selects these columns, so
   deploying admin-web before this migration breaks that page.**
2. `supabase/red-list-migration.sql` — creates `visitor_red_list` and adds two
   nullable columns to `visitor_registrations`. Depends on (1).
3. `supabase/checkout-override-audit-migration.sql` — creates the
   `log_checkout_override` RPC. Depends on (1).
4. `supabase/id-number-format-migration.sql` — creates
   `public.is_valid_id_number()` and a `NOT VALID` CHECK constraint.
5. Deploy the new Edge Function:
   `supabase functions deploy check-red-list-face`
6. Then deploy admin-web and build the guard APK.

All four are plain SQL for the Supabase SQL Editor, written in the same style
as the existing files in `supabase/`. None drops a column or rewrites existing
data.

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
4. To browse locally *with* the scope on, add loopback:
   `ALLOWED_IP_RANGES=127.0.0.1/32,::1/128,203.0.113.0/24`.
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

**Files:** `admin-web/app/visit/(register)/page.tsx`,
`admin-web/app/visit/status/page.tsx`, `app/(guard)/pending.tsx`.
**Migrations:** none. No schema, status, or stored-field change, so **existing
records are untouched and render exactly as before.**

**How to test.** Open `/visit` → the green "Keep your ID with you" panel is
below the consent box. Register, have a guard approve, then open `/visit/status`
→ the line under the QR code. In the guard app's Pending tab, each card shows
the guard-facing note above Approve/Reject. Open an old completed visit in
admin-web → Visitors page renders as before.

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

## Item 4 — Superadmin functions (documentation only)

**Answer: there is no superadmin role.** `profiles.account_type` is a Postgres
enum with exactly three values — `visitor`, `guard`, `admin`. There *is* an
account whose username is `superadmin`, but its `account_type` is `admin` and
its permissions are identical to any other administrator's. It is a break-glass
recovery account: it can sign in while `Blocked`, it is hidden from the Admin
Roster, and it cannot be blocked or password-reset from the console. Nothing
more.

`docs/ROLES_AND_PERMISSIONS.md` contains the full role × function table, the
four layers where authorization is actually enforced, what the `superadmin`
account really does today, **and the proposed split in section 5 — which is not
implemented and awaits your approval**, with the exact files and migration it
would touch and the risks (enum values cannot be removed; lockout risk if the
superadmin credentials are lost; and the real work being an audit of RLS
policies that live only in the database, not in this repo).

It also records one inconsistency found while documenting: `requireAdmin()`
enforces `account_status === 'Active'` with no superuser exemption, unlike the
login screen and the protected layout. Not reachable through the UI, so a
latent inconsistency rather than a live bug.

**Files:** `docs/ROLES_AND_PERMISSIONS.md` (new). **Migrations:** none.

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

## What I could NOT fully do

**1. Guard mobile app IP restriction — investigated, not built.**
You asked me to check whether `guard_login_attempt` (or a pre-login Edge
Function) can read the client IP via
`current_setting('request.headers', true)` and refuse a login from outside the
allowlist, **and to verify the header is actually present rather than assume
it.** I could not run that test: the Supabase MCP connection returns
`Unauthorized`, the Supabase CLI is not installed, and there is no database
password in `.env.local`. PostgREST does document exposing request headers to
SQL this way, so it is plausible — but building a login gate on an unverified
assumption is exactly what you told me not to do. If the header turns out to be
absent or rewritten by Supabase's own proxy, the check would either do nothing
or lock out every guard. **Not implemented; documented in
`docs/INTRANET_SETUP.md` §6.3 as untested.** Give me database access and this
is a 15-minute test.

**2. Audit trigger enrichment (part of item 6).**
Registration and checkout transitions are still logged by the existing
`log_visitor_registration_change` trigger *without* `reason` / `details` —
those entries expand to "No additional details". Enriching them needs
`CREATE OR REPLACE` on that trigger, and I will not write a replacement for a
function whose current source I have not read. Same blocker as (1). Everything
*else* in item 6 is done: the columns exist, the UI is built, and every
application-written audit row carries a reason. Run
`select pg_get_functiondef('public.log_visitor_registration_change'::regproc);`
and I will finish it.

**3. Migrations not applied, Edge Function not deployed.** Same blocker, plus
no Supabase CLI. See the deployment-order section at the top.

**4. ESLint is not configured in `admin-web`.** There is no eslint config and no
eslint in `node_modules`, so `npm run lint` drops into an interactive
"How would you like to configure ESLint?" prompt and can never complete
non-interactively. **I substituted `npx tsc --noEmit` + `npm run build` after
every item** (Next's build type-checks the whole app). Both pass on every
commit, and the guard app's `npx tsc --noEmit` passes too. Say the word and I
will set ESLint up as its own commit.

**5. No end-to-end run against live data.** Because the migrations are
unapplied, verification was: typecheck, production build, and isolated logic
tests for the two pieces with real algorithmic risk (52 assertions for IP/CIDR
matching, 49 for ID formats). The UI flows above have **not** been clicked
through against a live database — that is the testing list in each item.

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
7. **`Not Matched` is never written any more.** If you need it for reporting
   continuity, say so.
8. **The checkout escalation exists at all.** Without it a camera fault or an
   AWS outage traps visitors as permanently `Active`.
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
14. **The ID normalization rule now exists in three places** — a generated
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
> verified by the visitor, and so that the guard can compare the document
> against the visitor's captured facial image at approval; it is never
> collected. Automated facial verification at checkout, performed against the
> facial image captured at registration, replaces physical custody of the card
> as the mechanism assuring that the individual exiting is the individual who
> entered.
>
> This change also removes a data-protection exposure and an operational
> liability inherent in the previous process — the accumulation of unsecured
> identification documents at the guard post, and the university's
> responsibility for their loss or misuse — while providing a stronger
> assurance of identity than visual inspection of a surrendered card afforded.
> Because the policy change inverts a long-standing expectation, the system
> states it explicitly at three points in the workflow: on the privacy consent
> screen, on the issued visitor pass, and on the guard's approval screen.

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
