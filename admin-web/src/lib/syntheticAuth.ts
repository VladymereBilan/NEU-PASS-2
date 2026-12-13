// Guard and admin accounts are provisioned by an admin, not self-serve, and
// log in with a username rather than an email. Supabase Auth requires an
// email-shaped identifier, so usernames map to a synthetic internal address
// nobody actually receives mail at. Keep these domains in sync with
// GUARD_EMAIL_DOMAIN in the root app's src/lib/guardAuth.ts.
const GUARD_EMAIL_DOMAIN = "guard.neu-pass.internal";
const ADMIN_EMAIL_DOMAIN = "admin.neu-pass.internal";

export function guardUsernameToEmail(username: string) {
  return `${username.trim().toLowerCase()}@${GUARD_EMAIL_DOMAIN}`;
}

export function adminUsernameToEmail(username: string) {
  return `${username.trim().toLowerCase()}@${ADMIN_EMAIL_DOMAIN}`;
}

// A single break-glass admin account (account_type is still 'admin' — same
// permissions as any other admin, nothing extra) that is exempt from the
// account_status === "Active" gate enforced in login/page.tsx and
// (protected)/layout.tsx. Everything else about it is a normal admin
// account: if the only other admin account is ever Blocked, mis-configured,
// or its password lost, this one still logs in. Seeded by
// scripts/seed-accounts.mjs; credentials are handed to the adviser/Commander
// Reggie, not published here.
//
// RETIRED AS AN AUTHORIZATION CONCEPT (December 2026, superadmin role split).
//
// This used to be how the break-glass account was recognised, because
// account_type had no value for it: every check that needed to treat it
// specially matched on its username. The role is real now --
// profiles.account_type = 'superadmin' -- so authorization reads the role, and
// matching a username is no longer an access-control decision anywhere in this
// app. isSuperuserUsername() is gone; nothing imports it.
//
// The name itself survives only as seed identity, in scripts/seed-accounts.mjs,
// which needs to know which usernames to create and promote. If you find
// yourself reaching for a username comparison to decide what someone may do,
// use the role instead -- that is the whole point of the split.
const SUPERUSER_USERNAMES = ["superadmin", "superadmin2"] as const;

export type SuperuserUsername = (typeof SUPERUSER_USERNAMES)[number];
