// Shared ID-number normalization for red-list matching.
//
// Must stay byte-for-byte equivalent to the generated column in
// supabase/red-list-migration.sql:
//
//   upper(regexp_replace(id_number, '[^A-Za-z0-9]', '', 'g'))
//
// and to normalizeIdNumberForMatching() in the root Expo app's
// src/services/RedListService.ts (the two npm projects share no code — see
// CLAUDE.md). If these three ever drift, a red-listed visitor silently stops
// being matched, which is a security failure that no test would notice.
//
// Stripping punctuation and case is what makes "12-345678901-2",
// "12 345678901 2" and "123456789012" the same ID: a visitor retyping their
// own ID number with different grouping is normal, and must not be a way
// around the list.
export function normalizeIdNumberForMatching(idNumber: string): string {
  return (idNumber ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}
