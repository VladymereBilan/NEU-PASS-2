import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

// Writes to public.audit_logs from admin-web's Server Actions.
//
// Before this existed the table had exactly one writer — the
// log_visitor_registration_change trigger on visitor_registrations — so no
// administrative action was recorded anywhere. audit_logs has no client-facing
// insert policy by design, which is why this goes through the service_role
// client; that also means it must only ever be reached from a Server Action
// that has already verified the caller is an active admin.
//
// See supabase/audit-log-details-migration.sql for the reason/details columns
// and the shape convention below.

export type AuditLogDetails = {
  // Human-readable name for target_id. A raw uuid tells an admin reading the
  // log nothing, and audit_logs holds no foreign keys to resolve it with.
  targetLabel?: string;
  // Relevant field values immediately before and after the change. Only the
  // fields the action actually touched, not whole rows.
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
} & Record<string, unknown>;

export type AuditLogEntry = {
  action: string;
  actorId: string | null;
  actorLabel: string;
  targetType?: string | null;
  targetId?: string | null;
  reason?: string | null;
  details?: AuditLogDetails | null;
};

export async function writeAuditLog(entry: AuditLogEntry): Promise<void> {
  // Deliberately never throws.
  //
  // Every caller writes its audit row *after* the action it describes has
  // already succeeded — the account is created, the password is changed. If
  // this insert then failed and the error propagated, the admin would be told
  // their action failed when it did not, and would likely repeat it. A missing
  // audit row is the lesser harm, and it is surfaced in the server logs.
  //
  // The consequence to be aware of: an audit gap here is silent to the user.
  // That is the right trade for this project (one physical gate, a handful of
  // admins) but it is not the right trade for a system where the audit trail
  // is itself a compliance artifact — there, the action and its audit row
  // belong in one database transaction.
  try {
    const admin = createAdminClient();
    const { error } = await admin.from("audit_logs").insert({
      action: entry.action,
      actor_id: entry.actorId,
      actor_label: entry.actorLabel,
      target_type: entry.targetType ?? null,
      target_id: entry.targetId ?? null,
      reason: entry.reason?.trim() || null,
      details: entry.details ?? null
    });

    if (error) {
      console.error("[audit] failed to write audit row", {
        action: entry.action,
        message: error.message
      });
    }
  } catch (exception) {
    console.error("[audit] failed to write audit row", {
      action: entry.action,
      message: exception instanceof Error ? exception.message : String(exception)
    });
  }
}

// Shared validation for the actions that require an admin to type a reason
// (blocking/unblocking an account, adding to or removing from the red list).
// Returns the trimmed reason, or throws with the message the UI shows.
const REASON_MIN_LENGTH = 3;
const REASON_MAX_LENGTH = 500;

export function requireReason(reason: unknown, subject: string): string {
  if (typeof reason !== "string") {
    throw new Error(`A reason is required to ${subject}.`);
  }

  const trimmed = reason.trim();

  if (trimmed.length < REASON_MIN_LENGTH) {
    throw new Error(`Please give a reason to ${subject} (at least ${REASON_MIN_LENGTH} characters).`);
  }

  if (trimmed.length > REASON_MAX_LENGTH) {
    throw new Error(`The reason is too long (maximum ${REASON_MAX_LENGTH} characters).`);
  }

  return trimmed;
}
