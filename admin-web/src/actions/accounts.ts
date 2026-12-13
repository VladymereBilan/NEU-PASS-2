"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { requireAdmin, requireAdminActor } from "@/lib/requireAdmin";
import { requireReason, writeAuditLog } from "@/lib/auditLog";
import { adminUsernameToEmail, guardUsernameToEmail, isSuperuserUsername } from "@/lib/syntheticAuth";
import { escapeLikePattern } from "@/lib/likeEscape";
import { passwordPolicyError } from "@/lib/passwordPolicy";
import { usernamePolicyError } from "@/lib/usernamePolicy";

export type AccountStatus = "Active" | "Blocked";

export type GuardAccount = {
  id: string;
  fullName: string;
  username: string;
  accountStatus: AccountStatus;
  createdAt: string;
};

export type AdminAccount = {
  id: string;
  fullName: string;
  username: string;
  accountStatus: AccountStatus;
  createdAt: string;
};

// Postgres unique-violation error code — used to give a friendly message
// when a race between the pre-check and the insert lets two concurrent
// requests both attempt the same username.
const UNIQUE_VIOLATION = "23505";

// A profile flip alone only stops *new* logins (the apps check account_status
// at sign-in). Banning the Auth user as well stops an already-signed-in
// session from refreshing its token, so a blocked account can't keep working
// for as long as its refresh token lives — e.g. a phone that missed the
// realtime "Blocked" event. Unbanning on re-activation keeps the two in sync.
async function syncAuthBan(admin: ReturnType<typeof createAdminClient>, id: string, status: AccountStatus) {
  const { error } = await admin.auth.admin.updateUserById(id, {
    ban_duration: status === "Blocked" ? "876000h" : "none"
  });
  if (error) throw new Error(error.message);
}

export async function listGuardAccounts(): Promise<GuardAccount[]> {
  await requireAdmin();

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, username, account_status, created_at")
    .eq("account_type", "guard")
    .order("created_at", { ascending: false });

  if (error) throw new Error(error.message);

  return (data ?? []).map((row) => ({
    id: row.id,
    fullName: row.full_name,
    username: row.username ?? "",
    accountStatus: row.account_status as AccountStatus,
    createdAt: row.created_at
  }));
}

// Shared by createGuardAccount/createAdminAccount: creates the Auth user,
// then promotes the trigger-created default profile row to the right
// account_type/username. If that second step fails for any reason, the Auth
// user is deleted again rather than left behind as an orphaned account stuck
// at the trigger's default account_type='visitor' with no username.
async function createManagedAccount(input: {
  accountType: "guard" | "admin";
  fullName: string;
  username: string;
  password: string;
  accountStatus: AccountStatus;
  toEmail: (username: string) => string;
  duplicateMessage: string;
}) {
  const admin = createAdminClient();

  // Pre-check against `profiles` (not auth.admin.listUsers, which paginates
  // and could miss an existing match) so a duplicate username is rejected
  // before an auth user is ever created — avoids leaving an orphaned
  // auth.users row behind in the common case. A concurrent request can still
  // race past this check; the unique-violation handling below on the actual
  // write is what closes that gap.
  const { data: existingProfile } = await admin
    .from("profiles")
    .select("id")
    .eq("account_type", input.accountType)
    .ilike("username", escapeLikePattern(input.username))
    .maybeSingle();

  if (existingProfile) {
    throw new Error(input.duplicateMessage);
  }

  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email: input.toEmail(input.username),
    password: input.password,
    email_confirm: true
  });

  if (createError) {
    throw new Error(createError.message);
  }

  const { error: updateError } = await admin
    .from("profiles")
    .update({
      account_type: input.accountType,
      username: input.username,
      full_name: input.fullName,
      account_status: input.accountStatus
    })
    .eq("id", created.user.id);

  if (updateError) {
    // Roll back the just-created Auth user so it doesn't linger as an
    // invisible, functioning login with no matching guard/admin profile.
    await admin.auth.admin.deleteUser(created.user.id).catch(() => {});

    if (updateError.code === UNIQUE_VIOLATION) {
      throw new Error(input.duplicateMessage);
    }
    throw new Error(updateError.message);
  }

  return { id: created.user.id };
}

export async function createGuardAccount(input: {
  fullName: string;
  username: string;
  password: string;
  accountStatus: AccountStatus;
}) {
  const actor = await requireAdminActor();

  const fullName = input.fullName.trim();
  const username = input.username.trim();
  const password = input.password.trim();

  if (!fullName || !username || !password) {
    throw new Error("All guard account fields are required.");
  }

  const usernameError = usernamePolicyError(username);
  if (usernameError) throw new Error(usernameError);

  const passwordError = passwordPolicyError(password);
  if (passwordError) throw new Error(passwordError);

  const created = await createManagedAccount({
    accountType: "guard",
    fullName,
    username,
    password,
    accountStatus: input.accountStatus,
    toEmail: guardUsernameToEmail,
    duplicateMessage: "A guard account already exists for this username."
  });

  await writeAuditLog({
    action: "Guard account created",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "guard_account",
    targetId: created.id,
    reason: `Guard account created by ${actor.actorLabel}.`,
    details: {
      targetLabel: `${username} (${fullName})`,
      after: { accountType: "guard", accountStatus: input.accountStatus }
    }
  });

  return created;
}

// `reason` is required rather than optional: blocking a guard takes away a
// working account mid-shift, and "who did this and why" is the whole point of
// recording it. Validated server-side, not just in the UI, because a Server
// Action is reachable directly over the network.
export async function setGuardAccountStatus(id: string, status: AccountStatus, reason: string) {
  const actor = await requireAdminActor();
  const auditReason = requireReason(
    reason,
    status === "Blocked" ? "block this guard account" : "unblock this guard account"
  );

  const admin = createAdminClient();

  // Read the row first so the audit entry can name the account and record the
  // status it actually moved from, instead of only where it ended up.
  const { data: targetProfile } = await admin
    .from("profiles")
    .select("username, full_name, account_status")
    .eq("id", id)
    .eq("account_type", "guard")
    .maybeSingle();

  const { error } = await admin
    .from("profiles")
    .update({ account_status: status })
    .eq("id", id)
    .eq("account_type", "guard");

  if (error) throw new Error(error.message);

  await writeAuditLog({
    action: status === "Blocked" ? "Guard account blocked" : "Guard account unblocked",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "guard_account",
    targetId: id,
    reason: auditReason,
    details: {
      targetLabel: targetProfile
        ? `${targetProfile.username ?? ""} (${targetProfile.full_name ?? ""})`.trim()
        : undefined,
      before: { accountStatus: targetProfile?.account_status ?? "unknown" },
      after: { accountStatus: status }
    }
  });
}

export async function listAdminAccounts(): Promise<AdminAccount[]> {
  await requireAdmin();

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, username, account_status, created_at")
    .eq("account_type", "admin")
    .order("created_at", { ascending: false });

  if (error) throw new Error(error.message);

  // The break-glass superuser account is deliberately never shown in this
  // console — the whole point is that only whoever holds its credentials
  // outside the app knows it exists, not every admin who opens Users.
  return (data ?? [])
    .filter((row) => !isSuperuserUsername(row.username))
    .map((row) => ({
      id: row.id,
      fullName: row.full_name,
      username: row.username ?? "",
      accountStatus: row.account_status as AccountStatus,
      createdAt: row.created_at
    }));
}

export async function createAdminAccount(input: {
  fullName: string;
  username: string;
  password: string;
}) {
  const actor = await requireAdminActor();

  const fullName = input.fullName.trim();
  const username = input.username.trim();
  const password = input.password.trim();

  if (!fullName || !username || !password) {
    throw new Error("All admin account fields are required.");
  }

  const usernameError = usernamePolicyError(username);
  if (usernameError) throw new Error(usernameError);

  const passwordError = passwordPolicyError(password);
  if (passwordError) throw new Error(passwordError);

  const created = await createManagedAccount({
    accountType: "admin",
    fullName,
    username,
    password,
    accountStatus: "Active",
    toEmail: adminUsernameToEmail,
    duplicateMessage: "An admin account already exists for this username."
  });

  await writeAuditLog({
    action: "Admin account created",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "admin_account",
    targetId: created.id,
    reason: `Admin account created by ${actor.actorLabel}.`,
    details: {
      targetLabel: `${username} (${fullName})`,
      after: { accountType: "admin", accountStatus: "Active" }
    }
  });

  return created;
}

// Admins can block one another (e.g. a departing or compromised account) but
// never their own — otherwise a single admin could lock every admin out at
// once with no one left able to undo it.
export async function setAdminAccountStatus(id: string, status: AccountStatus, reason: string) {
  const actor = await requireAdminActor();

  if (id === actor.userId) {
    throw new Error("You cannot change the status of your own account.");
  }

  const auditReason = requireReason(
    reason,
    status === "Blocked" ? "block this admin account" : "unblock this admin account"
  );

  const admin = createAdminClient();

  // The break-glass superuser account is exempt from the Active-status login
  // gate anyway (see isSuperuserUsername), but block this action outright so
  // it can't even be hidden-blocked by another admin who somehow has its id.
  const { data: targetProfile } = await admin
    .from("profiles")
    .select("username, full_name, account_status")
    .eq("id", id)
    .maybeSingle();

  if (isSuperuserUsername(targetProfile?.username)) {
    throw new Error("This account cannot be managed from here.");
  }

  const { error } = await admin
    .from("profiles")
    .update({ account_status: status })
    .eq("id", id)
    .eq("account_type", "admin");

  if (error) throw new Error(error.message);

  await writeAuditLog({
    action: status === "Blocked" ? "Admin account blocked" : "Admin account unblocked",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "admin_account",
    targetId: id,
    reason: auditReason,
    details: {
      targetLabel: targetProfile
        ? `${targetProfile.username ?? ""} (${targetProfile.full_name ?? ""})`.trim()
        : undefined,
      before: { accountStatus: targetProfile?.account_status ?? "unknown" },
      after: { accountStatus: status }
    }
  });
}

export async function getOwnAccount(): Promise<{
  id: string;
  username: string;
  recoveryEmail: string | null;
}> {
  const user = await requireAdmin();

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("profiles")
    .select("username, recovery_email")
    .eq("id", user.id)
    .maybeSingle();

  if (error) throw new Error(error.message);

  return {
    id: user.id,
    username: data?.username ?? "",
    recoveryEmail: data?.recovery_email ?? null
  };
}

// Only ever writes the caller's own row (scoped by their own auth.uid()), so
// this is safe to expose without the "which account am I touching" checks
// the id-taking functions below need.
export async function updateOwnRecoveryEmail(email: string) {
  const actor = await requireAdminActor();

  const trimmed = email.trim();
  if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new Error("Enter a valid email address.");
  }

  const admin = createAdminClient();
  const { error } = await admin
    .from("profiles")
    .update({ recovery_email: trimmed || null })
    .eq("id", actor.userId);

  if (error) throw new Error(error.message);

  // Audited because this address is where a password-reset link is sent —
  // changing it changes who can take over the account. The address itself is
  // deliberately not recorded in the audit row; that the recovery email was
  // changed, by whom, and when is what matters, and the log is readable by
  // every other admin.
  await writeAuditLog({
    action: trimmed ? "Admin recovery email updated" : "Admin recovery email cleared",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "admin_account",
    targetId: actor.userId,
    reason: `Recovery email ${trimmed ? "updated" : "cleared"} by ${actor.actorLabel} on their own account.`,
    details: { targetLabel: actor.actorLabel }
  });
}

// Shared by both guard and admin rows. Only ever targets a profile this
// admin console itself manages — never a visitor — since a Server Action is
// reachable directly over the network and the caller controls `id`.
export async function resetAccountPassword(id: string, newPassword: string) {
  const actor = await requireAdminActor();

  const password = newPassword.trim();
  const passwordError = passwordPolicyError(password);
  if (passwordError) throw new Error(passwordError);

  const admin = createAdminClient();
  const { data: targetProfile } = await admin
    .from("profiles")
    .select("account_type, username, full_name")
    .eq("id", id)
    .maybeSingle();

  if (targetProfile?.account_type !== "guard" && targetProfile?.account_type !== "admin") {
    throw new Error("Can only reset passwords for guard or admin accounts.");
  }

  if (isSuperuserUsername(targetProfile.username)) {
    throw new Error("This account cannot be managed from here.");
  }

  const { error } = await admin.auth.admin.updateUserById(id, { password });
  if (error) throw new Error(error.message);

  // Auto-generated reason: unlike block/unblock there is no judgement call to
  // capture here, and the password itself must obviously never be recorded.
  await writeAuditLog({
    action: "Account password reset",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: targetProfile.account_type === "admin" ? "admin_account" : "guard_account",
    targetId: id,
    reason: `Password reset by ${actor.actorLabel}.`,
    details: {
      targetLabel: `${targetProfile.username ?? ""} (${targetProfile.full_name ?? ""})`.trim(),
      accountType: targetProfile.account_type
    }
  });
}
