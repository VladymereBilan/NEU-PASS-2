// One-off bootstrap script: creates the demo guard01/admin01 Supabase Auth
// accounts plus the two superadmin accounts, and sets their
// profiles.account_type. Requires SUPABASE_SERVICE_ROLE_KEY
// (never commit it, never paste it into chat) — run with:
//
//   node --env-file=.env.local scripts/seed-accounts.mjs
//
// Environment variables read:
//   EXPO_PUBLIC_SUPABASE_URL     required
//   SUPABASE_SERVICE_ROLE_KEY    required
//   SUPERADMIN2_PASSWORD         optional — the co-proponent's superadmin
//                                password. See the superadmin section at the
//                                bottom of this file; if unset, superadmin2 is
//                                skipped and nothing else changes.
//
// (add SUPABASE_SERVICE_ROLE_KEY to .env.local yourself first; if your Node
// version predates --env-file (20.6+), export the var in your shell instead)
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";

const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
  console.error(
    "Missing EXPO_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in the environment."
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { autoRefreshToken: false, persistSession: false }
});

// Keep in sync with GUARD_EMAIL_DOMAIN in src/lib/guardAuth.ts.
const GUARD_EMAIL_DOMAIN = "guard.neu-pass.internal";
const ADMIN_EMAIL_DOMAIN = "admin.neu-pass.internal";

async function seedAccount({ email, password, accountType, username, fullName }) {
  const { data: existing, error: listError } = await supabase.auth.admin.listUsers();
  if (listError) throw listError;

  const already = existing.users.find((u) => u.email === email);
  let userId;

  if (already) {
    console.log(`${email} already exists, reusing it.`);
    userId = already.id;
  } else {
    const { data, error } = await supabase.auth.admin.createUser({
      email,
      password,
      email_confirm: true
    });
    if (error) throw error;
    userId = data.user.id;
    console.log(`Created auth user for ${email}.`);
  }

  // trg_handle_new_auth_user already inserted a default account_type='visitor'
  // profile row for a newly-created user; this brings it (or an existing row,
  // if re-running) up to the correct account_type/username.
  const { error: updateError } = await supabase
    .from("profiles")
    .update({
      account_type: accountType,
      username,
      full_name: fullName,
      account_status: "Active"
    })
    .eq("id", userId);

  if (updateError) throw updateError;
  console.log(`profiles.account_type set to '${accountType}' for ${email}.`);
  return { userId, created: !already };
}

await seedAccount({
  email: `guard01@${GUARD_EMAIL_DOMAIN}`,
  password: "guard123",
  accountType: "guard",
  username: "guard01",
  fullName: "Demo Guard Account"
});

await seedAccount({
  email: `admin01@${ADMIN_EMAIL_DOMAIN}`,
  password: "admin123",
  accountType: "admin",
  username: "admin01",
  fullName: "Demo Admin Account"
});

// ---------------------------------------------------------------------------
// Superadmin accounts
// ---------------------------------------------------------------------------
// These hold account_type = 'superadmin', a real role since December 2026 (see
// docs/ROLES_AND_PERMISSIONS.md), not 'admin' as before. A superadmin is the
// only role that can create administrator accounts, block or unblock them,
// reset an administrator's password, or see the admin roster. An ordinary admin
// runs the gate -- guards, visitors, the red list, reports, audit log -- and can
// no longer do any of those four things.
//
// Both are also exempt from the account_status === "Active" login gate, so
// break-glass recovery works even if the account was blocked directly in the
// database.
//
// TWO of them, held by different people, on purpose. Once administrator
// creation sits behind this role, losing the only superadmin credentials means
// nobody can create an administrator again without direct database access.
// A second holder is the cheapest insurance against that, and the reason
// superadmin2 exists.
//
// PASSWORDS
//
//   superadmin   generated fresh here and printed ONCE, on the run that creates
//                it. Hand it to whoever holds emergency access and store it
//                outside this repo.
//
//   superadmin2  read from SUPERADMIN2_PASSWORD in the environment -- put it in
//                the root .env.local, which is gitignored. It comes from the
//                environment rather than being generated because this account
//                is handed to a second person (the co-proponent), who needs to
//                choose or receive it out of band; an env var keeps it out of
//                this file and out of git. It is NEVER printed by this script,
//                not even on creation: whoever sets the variable already knows
//                it.
//
// Set it before running:  SUPERADMIN2_PASSWORD=... in .env.local
//
// If it is absent, superadmin2 is skipped with a notice rather than created
// with a weak default -- a privileged account with a guessable password is
// worse than no second account at all.
const superuserPassword = randomBytes(9).toString("base64url");
const superuserResult = await seedAccount({
  email: `superadmin@${ADMIN_EMAIL_DOMAIN}`,
  password: superuserPassword,
  accountType: "superadmin",
  username: "superadmin",
  fullName: "Superadmin (Break-Glass) Account"
});

if (superuserResult.created) {
  console.log("\n=== Superadmin account created ===");
  console.log("Username: superadmin");
  console.log(`Password: ${superuserPassword}`);
  console.log(
    "This password will not be shown again - store it securely and hand it to whoever should hold emergency access.\n"
  );
} else {
  console.log("superadmin already exists - leaving its password unchanged.");
}

const superuser2Password = (process.env.SUPERADMIN2_PASSWORD ?? "").trim();

if (!superuser2Password) {
  console.log(
    "\nSUPERADMIN2_PASSWORD is not set - skipping superadmin2.\n" +
      "  Add SUPERADMIN2_PASSWORD to .env.local and re-run to create the\n" +
      "  co-proponent's superadmin account. Nothing else is affected."
  );
} else if (superuser2Password.length < 8) {
  // Mirrors the admin console's own password rule, so a seeded privileged
  // account can never be weaker than one created through the UI.
  console.error(
    "SUPERADMIN2_PASSWORD is shorter than 8 characters - refusing to create a privileged account with it."
  );
  process.exit(1);
} else {
  const superuser2Result = await seedAccount({
    email: `superadmin2@${ADMIN_EMAIL_DOMAIN}`,
    password: superuser2Password,
    accountType: "superadmin",
    username: "superadmin2",
    fullName: "Superadmin (Co-Proponent) Account"
  });

  // Deliberately echoes nothing about the password in either branch.
  console.log(
    superuser2Result.created
      ? "Created superadmin2 using the password from SUPERADMIN2_PASSWORD."
      : "superadmin2 already exists - this script leaves an existing password unchanged."
  );
}

console.log("Done.");
