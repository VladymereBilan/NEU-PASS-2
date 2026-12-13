import { getActiveRedListEntries } from "../repositories/VisitorRepository";
import type { VisitorRegistration } from "../types/VisitorRegistration";

// Guard-side view of the red list (see supabase/red-list-migration.sql).
//
// Guards have SELECT-only RLS on visitor_red_list — they can read it to check
// a visitor they are about to approve, and can never add, lift, or edit an
// entry. Only an admin does that, from the admin console's Users page.
//
// Why the whole list is fetched rather than queried per registration: it holds
// tens of rows for a single gate, the Pending screen needs to match every row
// it shows, and one fetch also lets a face-match flag be resolved to its
// listing locally. One request per refresh, not one per visitor.

export type RedListEntry = {
  id: string;
  fullName: string;
  idType: string;
  idNumber: string;
  idNumberNormalized: string;
  reason: string;
  addedByLabel: string;
  createdAt: string;
};

export type RedListFlag =
  | { kind: "id"; entry: RedListEntry }
  | { kind: "face"; entry: RedListEntry; similarity: number | null };

// Must stay byte-for-byte equivalent to the generated column in
// supabase/red-list-migration.sql:
//
//   upper(regexp_replace(id_number, '[^A-Za-z0-9]', '', 'g'))
//
// and to normalizeIdNumberForMatching() in
// admin-web/src/lib/redListMatching.ts (the two npm projects share no code —
// see CLAUDE.md). If these three ever drift, a red-listed visitor silently
// stops being matched, which is a security failure nothing would notice.
export function normalizeIdNumberForMatching(idNumber: string): string {
  return (idNumber ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

export async function getActiveRedList(): Promise<RedListEntry[]> {
  return getActiveRedListEntries();
}

// Returns the strongest flag for a registration, or null.
//
// ID-number matches rank above face matches: an ID number is a deterministic
// match on the document the visitor presented, whereas a face match is an AWS
// Rekognition similarity score that can be wrong. When both apply, the guard
// should be reading the certain one.
//
// Matched on the normalized ID number alone, deliberately not on
// idType + idNumber — see the note in
// admin-web/src/actions/visitorRegistration.ts: requiring the type label to
// match too would let a visitor slip past by picking a different label for the
// same physical card.
export function findRedListFlag(
  registration: VisitorRegistration,
  entries: RedListEntry[]
): RedListFlag | null {
  if (entries.length === 0) return null;

  const normalized = normalizeIdNumberForMatching(registration.idNumber);
  if (normalized) {
    const idMatch = entries.find((entry) => entry.idNumberNormalized === normalized);
    if (idMatch) return { kind: "id", entry: idMatch };
  }

  if (registration.redListFaceMatchEntryId) {
    const faceMatch = entries.find(
      (entry) => entry.id === registration.redListFaceMatchEntryId
    );
    if (faceMatch) {
      return {
        kind: "face",
        entry: faceMatch,
        similarity: registration.redListFaceMatchScore
      };
    }
  }

  return null;
}
