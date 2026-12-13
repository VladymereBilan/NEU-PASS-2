import "server-only";
import { createClient } from "@/lib/supabase/server";

// Not itself a "use server" module — importable by Server Actions/Server
// Components without becoming a directly-invokable network endpoint.
//
// Server Actions are callable directly over the network by anyone who can
// reach this app, regardless of which page renders the button that
// triggers them — so every action that uses this must independently verify
// the caller is a signed-in admin before touching the service_role client.
// Never skip this just because the page that calls it happens to be behind
// the (protected) layout's own check.
//
// Two roles reach the console since the superadmin split (see
// docs/ROLES_AND_PERMISSIONS.md):
//
//   admin       runs the gate — guards, visitors, the red list, reports, audit
//   superadmin  all of the above, plus sole authority over administrator
//               accounts (create, block/unblock, password reset, roster)
//
// requireAdmin() admits both, because everything an admin can do a superadmin
// can also do. requireSuperadmin() is the narrower gate for the four
// account-management actions. There is no action an admin may perform that a
// superadmin may not.

export type ConsoleRole = "admin" | "superadmin";

const CONSOLE_ROLES: readonly string[] = ["admin", "superadmin"];

type ConsoleProfile = {
  account_type: string | null;
  account_status: string | null;
  username: string | null;
  full_name: string | null;
};

async function loadConsoleAccount(options: { superadminOnly: boolean }) {
  const supabase = await createClient();
  const {
    data: { user }
  } = await supabase.auth.getUser();

  if (!user) {
    throw new Error("Not authenticated.");
  }

  const { data } = await supabase
    .from("profiles")
    .select("account_type, account_status, username, full_name")
    .eq("id", user.id)
    .maybeSingle();

  const profile = (data ?? null) as ConsoleProfile | null;
  const role = profile?.account_type ?? null;

  if (!role || !CONSOLE_ROLES.includes(role)) {
    throw new Error("Only admins can perform this action.");
  }

  const isSuperadmin = role === "superadmin";

  if (options.superadminOnly && !isSuperadmin) {
    // Deliberately says what is required rather than pretending the action does
    // not exist: the person reading this is a signed-in administrator, and
    // "you need the superadmin account for this" is the useful answer.
    throw new Error("Only a superadmin can manage administrator accounts.");
  }

  // The superadmin role is exempt from the Active requirement, matching the
  // login screen and the protected layout. Before the split this check had no
  // exemption while those two did, so a superadmin account somehow set to
  // Blocked in the database could sign in and see the console but have every
  // Server Action fail — the inconsistency recorded in
  // docs/ROLES_AND_PERMISSIONS.md section 4. Resolved in the permissive
  // direction on purpose: break-glass recovery has to work precisely when
  // someone has blocked the account directly in the database, which is the one
  // situation where this matters at all. Ordinary admins are still blocked by
  // their status, which is what makes the console's Block button real.
  if (!isSuperadmin && profile?.account_status !== "Active") {
    throw new Error("Your admin account has been blocked.");
  }

  return { user, profile, role: role as ConsoleRole, isSuperadmin };
}

export async function requireAdmin() {
  const { user } = await loadConsoleAccount({ superadminOnly: false });
  return user;
}

// Narrower gate: creating an administrator, blocking/unblocking one, resetting
// an administrator's password, and reading the admin roster.
//
// For the roster and for block/unblock the database enforces this too — see
// profiles_select and set_admin_account_status() in
// supabase/superadmin-role-migration.sql. For account creation and password
// reset this check is the ONLY enforcement point, because both need the
// Supabase Auth Admin API, which cannot be called from SQL at any privilege
// level. That is a platform property, not an omission.
export async function requireSuperadmin() {
  const { user } = await loadConsoleAccount({ superadminOnly: true });
  return user;
}

// Same gate as requireAdmin(), but also returns the label to record as the
// acting personnel on an audit row. Prefers the username (what an admin signs
// in with and recognizes) over the synthetic internal email, which is an
// implementation detail nobody should see in a log.
export async function requireAdminActor(): Promise<{
  userId: string;
  actorLabel: string;
  role: ConsoleRole;
  isSuperadmin: boolean;
}> {
  const { user, profile, role, isSuperadmin } = await loadConsoleAccount({
    superadminOnly: false
  });

  return {
    userId: user.id,
    actorLabel: profile?.username?.trim() || profile?.full_name?.trim() || role,
    role,
    isSuperadmin
  };
}

// requireAdminActor() for the superadmin-only actions, so they get the audit
// label without each one re-reading the profile.
export async function requireSuperadminActor(): Promise<{
  userId: string;
  actorLabel: string;
}> {
  const { user, profile } = await loadConsoleAccount({ superadminOnly: true });

  return {
    userId: user.id,
    actorLabel: profile?.username?.trim() || profile?.full_name?.trim() || "superadmin"
  };
}
