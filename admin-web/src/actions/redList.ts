"use server";

import { createAdminClient } from "@/lib/supabase/admin";
import { requireAdminActor } from "@/lib/requireAdmin";
import { requireReason, writeAuditLog } from "@/lib/auditLog";
import { escapeLikePattern } from "@/lib/likeEscape";
import { normalizeIdNumberForMatching } from "@/lib/redListMatching";

// Red list management (see supabase/red-list-migration.sql).
//
// Every action here goes through the service_role client rather than the
// caller's own session, for two reasons: searching candidates needs ID numbers,
// which the Visitors page deliberately keeps off the wire, and the enforcement
// path in visitorRegistration.ts has to read the list from a *visitor's*
// session, which RLS correctly forbids. requireAdminActor() is what makes that
// safe — a Server Action is reachable directly over the network regardless of
// which page renders its button, so the caller is verified here, every time.

export type RedListEntry = {
  id: string;
  fullName: string;
  idType: string;
  idNumber: string;
  reason: string;
  addedByLabel: string;
  createdAt: string;
};

export type RedListCandidate = {
  fullName: string;
  idType: string;
  idNumber: string;
  faceImagePath: string | null;
  lastSeenAt: string;
  alreadyListed: boolean;
};

const CANDIDATE_LIMIT = 10;
const MAX_FIELD_LENGTH = 200;

export async function listRedList(): Promise<RedListEntry[]> {
  await requireAdminActor();

  const admin = createAdminClient();
  const { data, error } = await admin
    .from("visitor_red_list")
    .select("id, full_name, id_type, id_number, reason, added_by_label, created_at")
    .is("removed_at", null)
    .order("created_at", { ascending: false });

  if (error) throw new Error(error.message);

  return (data ?? []).map((row) => ({
    id: row.id,
    fullName: row.full_name,
    idType: row.id_type,
    idNumber: row.id_number,
    reason: row.reason,
    addedByLabel: row.added_by_label,
    createdAt: row.created_at
  }));
}

// Searches past registrations by name or ID number so an admin red-lists a
// real person who actually visited, rather than retyping their details (and
// their ID number, which has to match exactly for enforcement to work).
export async function searchRedListCandidates(query: string): Promise<RedListCandidate[]> {
  await requireAdminActor();

  const trimmed = (typeof query === "string" ? query : "").trim();
  if (trimmed.length < 2) return [];

  const admin = createAdminClient();
  const pattern = `%${escapeLikePattern(trimmed)}%`;

  const { data, error } = await admin
    .from("visitor_registrations")
    .select("full_name, id_type, id_number, face_image_path, created_at")
    .or(`full_name.ilike.${pattern},id_number.ilike.${pattern}`)
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) throw new Error(error.message);

  const { data: active, error: activeError } = await admin
    .from("visitor_red_list")
    .select("id_number_normalized")
    .is("removed_at", null);

  if (activeError) throw new Error(activeError.message);

  const listedNumbers = new Set((active ?? []).map((row) => row.id_number_normalized));

  // One row per person, not per visit: a frequent visitor would otherwise fill
  // the whole result list with the same name. Keyed by normalized ID number,
  // which is the same key enforcement uses. Rows arrive newest-first, so the
  // first occurrence is the most recent visit — and the one whose face photo
  // is most likely to still exist in Storage.
  const seen = new Map<string, RedListCandidate>();
  for (const row of data ?? []) {
    const key = normalizeIdNumberForMatching(row.id_number ?? "");
    if (!key || seen.has(key)) continue;

    seen.set(key, {
      fullName: row.full_name,
      idType: row.id_type,
      idNumber: row.id_number,
      faceImagePath: row.face_image_path ?? null,
      lastSeenAt: row.created_at,
      alreadyListed: listedNumbers.has(key)
    });

    if (seen.size >= CANDIDATE_LIMIT) break;
  }

  return [...seen.values()];
}

export async function addToRedList(input: {
  fullName: string;
  idType: string;
  idNumber: string;
  faceImagePath?: string | null;
  reason: string;
}): Promise<void> {
  const actor = await requireAdminActor();
  const reason = requireReason(input?.reason, "add this visitor to the red list");

  const fullName = (input.fullName ?? "").trim();
  const idType = (input.idType ?? "").trim();
  const idNumber = (input.idNumber ?? "").trim();

  if (!fullName || !idType || !idNumber) {
    throw new Error("Full name, ID type, and ID number are all required.");
  }
  if (
    fullName.length > MAX_FIELD_LENGTH ||
    idType.length > MAX_FIELD_LENGTH ||
    idNumber.length > MAX_FIELD_LENGTH
  ) {
    throw new Error("One of the fields is too long.");
  }
  if (!normalizeIdNumberForMatching(idNumber)) {
    throw new Error("The ID number must contain at least one letter or digit.");
  }

  const admin = createAdminClient();

  const { data: inserted, error } = await admin
    .from("visitor_red_list")
    .insert({
      full_name: fullName,
      id_type: idType,
      id_number: idNumber,
      reason,
      added_by: actor.userId,
      added_by_label: actor.actorLabel
    })
    .select("id")
    .single();

  if (error) {
    // 23505 = unique violation on the partial index over active entries.
    throw new Error(
      error.code === "23505"
        ? "This ID is already on the red list."
        : error.message
    );
  }

  // Copy the face photo *after* the insert, so the destination path can be
  // keyed by the new entry's id. Best effort: a missing or already-purged
  // source photo must not undo a red-listing an admin just made — it only
  // means the face check can't help for this entry, while the ID-number match
  // (the enforced one) still works.
  const faceImagePath = await copyFacePhotoForEntry(
    admin,
    inserted.id,
    typeof input.faceImagePath === "string" ? input.faceImagePath : null
  );

  await writeAuditLog({
    action: "Visitor added to red list",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "visitor_red_list",
    targetId: inserted.id,
    reason,
    details: {
      targetLabel: `${fullName} · ${idType} ${idNumber}`,
      after: {
        redListed: "Yes",
        idType,
        idNumber,
        faceCheckAvailable: faceImagePath ? "Yes" : "No"
      }
    }
  });
}

export async function removeFromRedList(id: string, reason: string): Promise<void> {
  const actor = await requireAdminActor();
  const removalReason = requireReason(reason, "remove this visitor from the red list");

  if (typeof id !== "string" || !id) {
    throw new Error("Invalid red list entry.");
  }

  const admin = createAdminClient();

  const { data: entry } = await admin
    .from("visitor_red_list")
    .select("full_name, id_type, id_number, reason")
    .eq("id", id)
    .is("removed_at", null)
    .maybeSingle();

  if (!entry) {
    throw new Error("That red list entry no longer exists, or has already been removed.");
  }

  // Lifted, not deleted — the original listing and the decision to lift it
  // both stay on the record. `.is("removed_at", null)` also makes this
  // idempotent against two admins clicking at once: the second update matches
  // no row.
  const { error } = await admin
    .from("visitor_red_list")
    .update({
      removed_at: new Date().toISOString(),
      removed_by: actor.userId,
      removed_by_label: actor.actorLabel,
      removal_reason: removalReason
    })
    .eq("id", id)
    .is("removed_at", null);

  if (error) throw new Error(error.message);

  await writeAuditLog({
    action: "Visitor removed from red list",
    actorId: actor.userId,
    actorLabel: actor.actorLabel,
    targetType: "visitor_red_list",
    targetId: id,
    reason: removalReason,
    details: {
      targetLabel: `${entry.full_name} · ${entry.id_type} ${entry.id_number}`,
      before: { redListed: "Yes", originalReason: entry.reason },
      after: { redListed: "No" }
    }
  });
}

// Copies the visitor's face photo to a red-list/ path inside the existing
// visitor-faces bucket, and stores that path on the entry.
//
// It has to be a copy rather than a reference: the monthly-archive function
// deletes the storage objects of the registration rows it purges, so the
// original path stops resolving after the first archive run that catches that
// visit. The red-list/ prefix is outside any {auth.uid()}/ folder, so no
// visitor's Storage policy grants access to it, and the archive never sees it
// in a purged row's id/face path.
async function copyFacePhotoForEntry(
  admin: ReturnType<typeof createAdminClient>,
  entryId: string,
  sourcePath: string | null
): Promise<string | null> {
  if (!sourcePath) return null;

  const extensionMatch = sourcePath.match(/\.[A-Za-z0-9]+$/);
  const destination = `red-list/${entryId}${extensionMatch ? extensionMatch[0] : ".jpg"}`;

  const { error: copyError } = await admin.storage
    .from("visitor-faces")
    .copy(sourcePath, destination);

  if (copyError) {
    console.error("[redList] face photo copy failed", {
      entryId,
      message: copyError.message
    });
    return null;
  }

  const { error: updateError } = await admin
    .from("visitor_red_list")
    .update({ face_image_path: destination })
    .eq("id", entryId);

  if (updateError) {
    console.error("[redList] face photo path update failed", {
      entryId,
      message: updateError.message
    });
    return null;
  }

  return destination;
}
