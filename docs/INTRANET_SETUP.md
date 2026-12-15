# Intranet access restriction — setup and limitations

NEU PASS must only be reachable from inside the New Era University network.
This document covers how that is enforced, how to turn it on and off, how to
demonstrate it, and — importantly — what it genuinely **cannot** cover.

---

## 1. What is deployed where

| Part | Runs on | Talks to the backend via |
|---|---|---|
| Admin console (`admin-web/app/(protected)/*`) | Vercel (`neu-pass.com`) | Next.js server + browser → Supabase REST; `service_role` inside Server Actions |
| Visitor web (`admin-web/app/visit/*`) | The **same** Vercel deployment | Browser → Supabase REST as an anonymous session; submission via a Server Action |
| Guard mobile app (`app/`, Expo APK) | Guards' own Android phones | **Directly** to Supabase REST + Edge Functions — no server of ours in between |

That table is the whole reason this feature has limits: only the first two rows
pass through code we control at request time.

---

## 2. How the restriction works

`admin-web/middleware.ts` checks every request before anything else happens
(before the Supabase session cookie is even refreshed). It resolves the caller's
IP, compares it against a configured list of allowed CIDR ranges, and on a
mismatch rewrites the request to `/access-restricted` with HTTP **403**.

A *rewrite* (not a redirect) is used so the address bar keeps the URL the user
asked for and the 403 status is honest about what happened.

The matching logic lives in `admin-web/src/lib/ipAllowlist.ts`. It is
dependency-free and normalizes IPv4 and IPv6 into one 128-bit comparison, so an
IPv4 range such as `203.0.113.0/24` still matches a request that arrives as the
IPv4-mapped address `::ffff:203.0.113.42`.

### Which IP is used

`x-real-ip` first, falling back to the leftmost entry of `x-forwarded-for`.

`x-real-ip` is preferred because Vercel writes it as a single value, whereas
`x-forwarded-for` is a list whose leftmost entry is only trustworthy as long as
every hop in front of the app **overwrites** it rather than appending to it.
**If NEU PASS is ever moved off Vercel, or placed behind another reverse proxy
or CDN, this assumption must be re-checked before the allowlist means
anything** — a proxy that appends would let a caller spoof their own IP by
sending the header themselves.

#### Verified against the live deployment — 16 December 2026

Spoofing was tested directly against `neu-pass.com/login` with
`IP_ALLOWLIST_SCOPE=admin` and `ALLOWED_IP_RANGES=203.0.113.0/24` active in
Production. **Every variant was refused with HTTP 403:**

| Request | Result |
| --- | --- |
| No headers (baseline) | 403 |
| `X-Forwarded-For: 203.0.113.5` | 403 |
| `X-Real-IP: 203.0.113.5` | 403 |
| Both together | 403 |
| Lowercase header names | 403 |
| `X-Forwarded-For: 203.0.113.5, 198.51.100.1` (forged leftmost) | 403 |
| `x-vercel-forwarded-for: 203.0.113.5` | 403 |
| `x-neu-pass-client-ip: 203.0.113.5` | 403 |

The status code alone only proves the request was refused, so the block page
was also read back: it reported the **same real caller IP whether or not the
spoofed headers were sent**. That is the actual finding — Vercel *overwrites*
`x-forwarded-for` and `x-real-ip` with the true client address rather than
appending to them, so a client-supplied value never reaches `getClientIp()`.

Switching to `x-vercel-forwarded-for` was therefore considered and **not
made**: it is the header the platform sets and cannot be forged, but on Vercel
it is no more trustworthy in practice than what the code already reads, and
Next 15 removed `NextRequest.ip` (the other common route), which would mean
adding `@vercel/functions` as a dependency for no gain in this deployment.
**The caveat above still stands in full** — this result is a property of
Vercel, not of the code, and must be re-tested if NEU PASS ever moves behind a
different proxy.

---

## 3. Configuration

Two environment variables, set in the Vercel project (Settings → Environment
Variables) or in `admin-web/.env.local` for local work.

### `ALLOWED_IP_RANGES`

Comma- or whitespace-separated CIDR blocks and/or bare addresses. IPv4 and IPv6
both work. Unparseable entries are skipped rather than crashing the app, so one
bad value pasted out of an email cannot take the deployment down.

```
ALLOWED_IP_RANGES=203.0.113.0/24,198.51.100.7,2001:db8:abcd::/48
```

Ask NEU IT for the university's **public egress** ranges — the addresses campus
traffic appears to come *from* on the public internet. Private/internal ranges
(`10.x`, `192.168.x`) are useless here: Vercel never sees them.

### `IP_ALLOWLIST_SCOPE`

| Value | Admin console | Visitor web (`/visit/*`) |
|---|---|---|
| `off` (default) | open | open |
| `admin` | **NEU network only** | open |
| `all` | **NEU network only** | **NEU network only** |

Anything unrecognized — including unset — is treated as `off`, deliberately: a
typo in this variable must never silently lock everyone out of a live site.

**`admin` is the intended production setting.** The visitor flow is used by
walk-up visitors on their own phones, typically on mobile data; putting an NEU
allowlist in front of it would reject every legitimate visitor at the gate.

**Switch to `all`** only once NEU provides gate Wi-Fi that visitors join before
registering. Then:

1. Get the gate Wi-Fi's public egress IP from NEU IT.
2. Add it to `ALLOWED_IP_RANGES` (it may differ from the staff/office range).
3. Set `IP_ALLOWLIST_SCOPE=all`.
4. Redeploy, then verify from a phone **on that Wi-Fi** that `/visit` loads, and
   from the same phone **on mobile data** that it shows the restricted page.

Do step 4 before relying on it. If the gate Wi-Fi uses a different egress than
you were told, `all` silently closes the gate to every visitor.

### Paths that stay public in every scope

- `/access-restricted` — the block page itself.
- `/privacy` — the Google Play listing for the guard app points here, and Play
  rejects a privacy-policy URL an anonymous crawler cannot fetch. The page holds
  only policy text, no data.
- `/_next/*` and any path ending in a filename with an extension — so the block
  page renders with its own styling and branding instead of as unstyled text.

---

## 4. Local development

Leave both variables unset. The default scope is `off`, so nothing is
restricted.

Note that **locally there is no client IP at all** (neither header is set by
`next dev`). The allowlist fails *closed* on an unknown IP, so if you do set
`IP_ALLOWLIST_SCOPE=admin` locally you will always see the block page. That is
intended — see the demo recipe below. To browse the console locally *with* the
scope on, add a loopback entry: `ALLOWED_IP_RANGES=127.0.0.1/32,::1/128`.

---

## 5. Demonstrating the block page (e.g. at the defense)

On the deployed site, set the allowlist to a range that is **not** yours and
redeploy:

```
IP_ALLOWLIST_SCOPE=admin
ALLOWED_IP_RANGES=203.0.113.0/24
```

`203.0.113.0/24` is a reserved documentation range (RFC 5737) that nobody can
actually be on, so every visit to `neu-pass.com/login` shows "Access restricted
to the NEU network", while `neu-pass.com/visit` keeps working — which
demonstrates both halves of `admin` scope in one shot. Set
`IP_ALLOWLIST_SCOPE=all` to show `/visit` being blocked too.

The block page prints the caller's own detected IP. That is intentional and not
a leak — the viewer already knows their own address, and it is exactly what NEU
IT needs in order to allowlist a legitimate campus location.

Afterwards, restore the real configuration (or set `IP_ALLOWLIST_SCOPE=off`).

### Rollback

Delete `IP_ALLOWLIST_SCOPE` (or set it to `off`) and redeploy. There is no
database state and no migration behind this feature, so that is a complete
rollback.

---

## 6. Limitations — read this before writing about it

### 6.1 The guard mobile app cannot be restricted this way

The Expo app talks straight to Supabase. No request from it ever passes through
`admin-web/middleware.ts`, so the allowlist above has no effect on it whatsoever.

### 6.2 The Supabase API itself cannot be IP-restricted

Supabase's REST/Auth/Storage gateway is a public endpoint by design. Supabase's
"Network Restrictions" feature restricts the **Postgres database port**, not the
API gateway, so it does not help here. Anyone holding the (publicly shipped)
anon key plus valid credentials can reach the API from anywhere on the internet.

What actually protects that surface is **not** network location:

- Row Level Security on every table, keyed to `auth.uid()` and
  `auth_account_type()`.
- State transitions exposed only as `SECURITY DEFINER` RPCs
  (`approve_visitor`, `reject_visitor`, `complete_checkout`) that each
  re-check the caller's role internally — guards have no `UPDATE` policy on
  `visitor_registrations` at all.
- Private Storage buckets, read only through short-lived signed URLs.
- A Postgres-backed 5-attempt / 30-second lockout on guard login
  (`guard_login_attempt`) and on admin login.

So the honest framing is: **the admin console is network-restricted; the data
layer is identity-restricted.** Both are real controls; they are not the same
control, and neither one substitutes for the other.

### 6.3 Options that were considered and not built

- **Gating guard login by source IP inside `guard_login_attempt`.** PostgREST
  does expose request headers to SQL via
  `current_setting('request.headers', true)`, so a `SECURITY DEFINER` function
  could in principle read `x-forwarded-for` and refuse a login from outside the
  allowlist. *Status: not yet verified against this project's live database, and
  not implemented.* It must not be built on an assumption — if the header turns
  out to be absent or rewritten by Supabase's own proxy, the check would either
  do nothing or lock out every guard. **See `docs/REVISION_SUMMARY.md` for the
  test result once it has actually been run.**
- **Routing all guard operations through Edge Functions that check source IP.**
  Technically sound (an Edge Function does see the caller's headers) but it means
  replacing every direct PostgREST read/write in the guard app with a function
  call — a large refactor well beyond this revision, and it would move
  authorization logic out of RLS, where it currently is, and into hand-written
  function code, where it is easier to get wrong.
- **Vercel WAF / Firewall IP rules.** This is the *stronger* option for the web
  app and is worth doing in addition to the middleware: WAF rules are evaluated
  at Vercel's edge and reject the request before a function is ever invoked,
  which also means an attacker cannot consume compute. It is configured in the
  Vercel dashboard rather than in this repository, which is why the middleware
  exists too — the middleware keeps the rule in version control, reviewable and
  deployable with the code, and works on any host.

The practical recommendation: run **both**. Middleware for the versioned,
portable, per-scope rule; Vercel WAF for edge-level enforcement of the same
ranges.
