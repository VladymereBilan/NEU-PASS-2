"use server";

import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { writeAuditLog } from "@/lib/auditLog";
import { normalizeIdNumberForMatching } from "@/lib/redListMatching";
import { validateIdNumber } from "@/lib/idNumberFormats";
import {
  ACCOMPANYING_MINORS_MAX,
  BUILDING_OPTIONS,
  EMAIL_PATTERN,
  FACE_VERIFICATION_MATCHED,
  FACE_VERIFICATION_READY_FOR_GUARD_REVIEW,
  ID_TYPE_OPTIONS,
  NAME_DIGIT_PATTERN,
  NAME_LETTER_PATTERN,
  PURPOSE_OPTIONS,
  isValidPhilippineMobile,
  normalizePhilippineMobile
} from "@/lib/visitorRegistrationConstants";

// Postgres unique-violation — the partial unique index on id_number (active
// registrations only) blocks a second Pending/Active registration under the
// same ID number, even from a different anonymous session.
const UNIQUE_VIOLATION = "23505";

const PURPOSE_VALUES = PURPOSE_OPTIONS.map((option) => option.value) as readonly string[];
const KNOWN_ID_TYPES = ID_TYPE_OPTIONS.filter((option) => option !== "Other") as readonly string[];

export type VisitorRegistrationInput = {
  fullName: string;
  address: string;
  contactNumber: string;
  email: string;
  idType: string;
  idNumber: string;
  idImagePath: string;
  purposeOfVisit: string;
  otherAgenda: string;
  building: string;
  accompanyingMinors: number;
  consentAccepted: boolean;
  faceImagePath: string;
  turnstileToken: string;
};

// Cloudflare Turnstile — bot protection on the public, unauthenticated
// /visit form (see components/Turnstile.tsx). If TURNSTILE_SECRET_KEY isn't
// configured, verification is skipped entirely (matches the client, which
// doesn't render the widget without NEXT_PUBLIC_TURNSTILE_SITE_KEY either) —
// this is a deliberate opt-in, not a silent bypass, so local/dev setups
// without Turnstile configured still work.
async function verifyTurnstileToken(token: string): Promise<boolean> {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true;
  if (!token) return false;

  try {
    const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret, response: token })
    });
    const data = (await response.json()) as { success: boolean };
    return data.success === true;
  } catch {
    // Cloudflare unreachable — fail closed rather than silently letting an
    // unverified submission through.
    return false;
  }
}

// The face-capture step's own client-side check (face/page.tsx, calling
// detect-face directly) is UX only — same as every other check in this
// file, it's browser JS anyone can skip, whether by calling this action
// directly or by racing past the client check before its response lands.
// Re-verified here for the same reason everything else below is. Fails
// open on any error — an infrastructure hiccup must never block a
// legitimate registration.
async function checkFacePresent(
  supabase: Awaited<ReturnType<typeof createClient>>,
  faceImagePath: string
): Promise<{ present: boolean }> {
  try {
    const { data, error } = await supabase.functions.invoke<{
      success: boolean;
      faceCount: number;
    }>("detect-face", { body: { faceImagePath } });
    if (error || !data?.success) return { present: true };
    return { present: data.faceCount > 0 };
  } catch {
    return { present: true };
  }
}

// Catches what the id_number unique index below can't: the same physical
// person registering again from a fresh anonymous session under a
// *different* ID document. Compares the new face photo against every
// currently Pending/Active registration's stored face photo via the
// check-duplicate-face edge function (AWS Rekognition) — admin-web has no
// direct AWS access of its own (see extract-id-text/compare-faces), so this
// has to go through an edge function rather than a local helper. Fails open
// on any error (misconfiguration, AWS outage, etc.) — an infrastructure
// hiccup here must never block a legitimate registration.
async function checkDuplicateFace(
  supabase: Awaited<ReturnType<typeof createClient>>,
  faceImagePath: string
): Promise<{ duplicate: boolean }> {
  try {
    const { data, error } = await supabase.functions.invoke<{
      success: boolean;
      duplicate: boolean;
    }>("check-duplicate-face", { body: { faceImagePath } });
    if (error || !data?.success) return { duplicate: false };
    return { duplicate: data.duplicate === true };
  } catch {
    return { duplicate: false };
  }
}

// Red list enforcement (see supabase/red-list-migration.sql).
//
// Matched on the normalized ID number ALONE, not on id_type + id_number.
// The red list is about a person; the ID number is the token that identifies
// them. Requiring the type label to match too would hand anyone a trivial
// bypass — pick "Other Government-Issued ID" instead of "Postal ID" for the
// same physical card and the match evaporates. The stored id_type is kept for
// display and for the audit record, just not as part of the key.
//
// Read with the service_role client, not the visitor's own session: RLS
// correctly gives a visitor no access to this table at all, and that is what
// keeps the list — and the fact of being on it — invisible to them.
//
// Fails CLOSED, unlike the face checks below. A lookup against one indexed
// local table is not an external dependency that can plausibly be down, so a
// failure here is far more likely to be a bug than an outage, and admitting a
// barred visitor is worse than making a legitimate one see the guard.
async function findRedListEntry(
  idNumber: string
): Promise<
  | { status: "clear" }
  | { status: "listed"; entryId: string; reason: string; fullName: string }
  | { status: "error" }
> {
  const normalized = normalizeIdNumberForMatching(idNumber);
  if (!normalized) return { status: "clear" };

  try {
    const admin = createAdminClient();
    const { data, error } = await admin
      .from("visitor_red_list")
      .select("id, full_name, reason")
      .eq("id_number_normalized", normalized)
      .is("removed_at", null)
      .limit(1)
      .maybeSingle();

    if (error) {
      console.error("[redList] enforcement lookup failed", { message: error.message });
      return { status: "error" };
    }
    if (!data) return { status: "clear" };

    return {
      status: "listed",
      entryId: data.id,
      reason: data.reason,
      fullName: data.full_name
    };
  } catch (exception) {
    console.error("[redList] enforcement lookup threw", {
      message: exception instanceof Error ? exception.message : String(exception)
    });
    return { status: "error" };
  }
}

// Face-based red-list check. Deliberately a FLAG, not a block: the result is
// stored on the registration row and shown to the guard on the Pending screen,
// where a person decides. A Rekognition false positive must never deny entry
// on its own.
//
// Skipped entirely when no active entry has a face photo, so a university with
// an empty red list pays nothing for this — no Edge Function invocation, no
// Rekognition call. Fails open, like checkFacePresent/checkDuplicateFace.
// The registration-time identity check, and the reason the guard no longer
// photographs anyone at checkout: the selfie just captured is compared against
// the face printed on the ID photo captured one step earlier (AWS Rekognition
// CompareFaces, via the compare-faces edge function).
//
// Runs here rather than in the browser for the same reason every other check
// in this file does — the result is what a guard acts on, and client JS can be
// made to say anything. The visitor is never shown it and is never rejected
// for it: a score at or above the function's threshold stores 'Matched', and
// everything else — a low score, no detectable face on the ID, an AWS error, a
// rate limit — stores 'Ready for Guard Review' with whatever score exists, so
// a guard compares the two photos themselves. Fails open, like the face checks
// above.
async function compareIdFace(
  supabase: Awaited<ReturnType<typeof createClient>>,
  idImagePath: string,
  faceImagePath: string
): Promise<{ matched: boolean; score: number | null }> {
  const unverified = { matched: false, score: null };

  try {
    const { data, error } = await supabase.functions.invoke<{
      success: boolean;
      similarity: number | null;
      matched: boolean;
    }>("compare-faces", { body: { idImagePath, faceImagePath } });

    if (error || !data?.success) return unverified;
    return {
      matched: data.matched === true,
      score: typeof data.similarity === "number" ? data.similarity : null
    };
  } catch {
    return unverified;
  }
}

async function checkRedListFace(
  supabase: Awaited<ReturnType<typeof createClient>>,
  faceImagePath: string
): Promise<{ score: number | null; entryId: string | null }> {
  const empty = { score: null, entryId: null };

  try {
    const admin = createAdminClient();
    const { count, error: countError } = await admin
      .from("visitor_red_list")
      .select("id", { count: "exact", head: true })
      .is("removed_at", null)
      .not("face_image_path", "is", null);

    if (countError || !count) return empty;

    const { data, error } = await supabase.functions.invoke<{
      success: boolean;
      matched: boolean;
      similarity: number | null;
      entryId: string | null;
    }>("check-red-list-face", { body: { faceImagePath } });

    if (error || !data?.success || !data.matched) return empty;

    return { score: data.similarity, entryId: data.entryId };
  } catch {
    return empty;
  }
}

// The Details/Face steps already validate all of this client-side for UX
// (instant feedback), but that's browser JS anyone can bypass by calling
// this action directly with arbitrary values — so every rule is re-checked
// here before anything touches the database. Mirrors the client-side
// `validate()` in details/page.tsx and the `hasValidDetails` check in
// face/page.tsx; keep both in sync if either changes.
// Generous caps — far above any real value, just enough to stop a direct
// call from stuffing megabytes of text into a row.
const MAX_TEXT_LENGTH = 200;
const MAX_ADDRESS_LENGTH = 500;
const MAX_AGENDA_LENGTH = 500;

const STRING_FIELDS = [
  "fullName",
  "address",
  "contactNumber",
  "email",
  "idType",
  "idNumber",
  "idImagePath",
  "purposeOfVisit",
  "otherAgenda",
  "building",
  "faceImagePath"
] as const;

function validate(input: VisitorRegistrationInput): string | null {
  // Server Actions are callable directly with arbitrary JSON, so don't trust
  // the declared types — a non-string would make the .trim() calls below throw.
  if (!input || typeof input !== "object") return "Invalid registration.";
  for (const field of STRING_FIELDS) {
    if (typeof input[field] !== "string") return "Invalid registration.";
  }
  if (typeof input.accompanyingMinors !== "number" || typeof input.consentAccepted !== "boolean") {
    return "Invalid registration.";
  }
  if (
    input.fullName.length > MAX_TEXT_LENGTH ||
    input.email.length > MAX_TEXT_LENGTH ||
    input.idType.length > MAX_TEXT_LENGTH ||
    input.idNumber.length > MAX_TEXT_LENGTH ||
    input.address.length > MAX_ADDRESS_LENGTH ||
    input.otherAgenda.length > MAX_AGENDA_LENGTH
  ) {
    return "One of the fields is too long.";
  }

  const fullName = input.fullName.trim();
  if (!fullName || !NAME_LETTER_PATTERN.test(fullName) || NAME_DIGIT_PATTERN.test(fullName)) {
    return "Full Name is missing or invalid.";
  }

  const address = input.address.trim();
  if (!address || !/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(address)) {
    return "Address is missing or invalid.";
  }

  if (!input.contactNumber.trim() || !isValidPhilippineMobile(input.contactNumber)) {
    return "Contact Number is missing or invalid.";
  }

  const email = input.email.trim();
  if (!email || !EMAIL_PATTERN.test(email)) {
    return "Email Address is missing or invalid.";
  }

  const idType = input.idType.trim();
  const isOtherIdType = idType.startsWith("Other: ") && idType.slice("Other: ".length).trim().length > 0;
  if (!idType || !(isOtherIdType || KNOWN_ID_TYPES.includes(idType))) {
    return "ID Type is missing or invalid.";
  }

  // Same per-ID-type format check the Details step runs, re-run here because
  // that one is browser JS anyone can skip by calling this action directly.
  // Shares one module with the client (lib/idNumberFormats.ts) so the two can
  // never disagree about what a valid PhilHealth or passport number looks
  // like. The DB has its own copy as a last line of defence — see
  // supabase/id-number-format-migration.sql.
  const idNumberCheck = validateIdNumber(idType, input.idNumber);
  if (!idNumberCheck.ok) {
    return idNumberCheck.message;
  }
  const idNumber = input.idNumber.trim();

  const purpose = input.purposeOfVisit.trim();
  if (!purpose || !PURPOSE_VALUES.includes(purpose)) {
    return "Purpose of Visit is missing or invalid.";
  }
  if (purpose === "Others" && !input.otherAgenda.trim()) {
    return "Please specify your agenda.";
  }

  const building = input.building.trim();
  if (!(BUILDING_OPTIONS as readonly string[]).includes(building)) {
    return "Building is missing or invalid.";
  }

  if (
    !Number.isInteger(input.accompanyingMinors) ||
    input.accompanyingMinors < 0 ||
    input.accompanyingMinors > ACCOMPANYING_MINORS_MAX
  ) {
    return "Number of Accompanying Minors is invalid.";
  }

  if (!input.consentAccepted) {
    return "Consent must be accepted before submitting.";
  }

  if (!input.idImagePath.trim() || !input.faceImagePath.trim()) {
    return "Missing ID or face photo.";
  }

  return null;
}

export async function submitVisitorRegistration(
  input: VisitorRegistrationInput
): Promise<{ error: string | null }> {
  const supabase = await createClient();
  const { data: userData, error: userError } = await supabase.auth.getUser();
  if (userError || !userData.user) {
    return { error: "Your session expired. Please reload this page and start again." };
  }

  const turnstileOk = await verifyTurnstileToken(
    typeof input?.turnstileToken === "string" ? input.turnstileToken : ""
  );
  if (!turnstileOk) {
    return { error: "Verification failed. Please reload the page and try again." };
  }

  const validationError = validate(input);
  if (validationError) return { error: validationError };

  // Storage paths are {auth.uid()}/{filename} by convention (see
  // visitorImageUpload.ts) — require the photos this submission references
  // actually belong to the submitting session, not a path reused/guessed
  // from elsewhere.
  const ownPrefix = `${userData.user.id}/`;
  if (!input.idImagePath.startsWith(ownPrefix) || !input.faceImagePath.startsWith(ownPrefix)) {
    return { error: "ID or face photo does not belong to this session." };
  }

  // Checked before the paid AWS calls below: a barred visitor shouldn't cost
  // a Rekognition invocation, and this is the cheapest check of the three.
  const redList = await findRedListEntry(input.idNumber.trim());

  if (redList.status === "error") {
    return {
      error:
        "We couldn't complete your registration right now. Please proceed to the guard on duty at the gate."
    };
  }

  if (redList.status === "listed") {
    // The visitor is told to see a guard and nothing more — not that a red
    // list exists, not why they are on it, not whose decision it was. The
    // guard has the reason; the visitor should be hearing it from a person.
    await writeAuditLog({
      action: "Registration blocked — visitor is on the red list",
      actorId: userData.user.id,
      // The same label the log_visitor_registration_change trigger writes for
      // a visitor's own submission (see
      // supabase/audit-trigger-enrichment-migration.sql) — one visitor must
      // read identically in the Personnel column whichever writer produced
      // the row, and a blocked attempt is still a visitor registering
      // themselves.
      actorLabel: "visitor (self-registered)",
      targetType: "visitor_red_list",
      targetId: redList.entryId,
      reason: redList.reason,
      details: {
        targetLabel: `${redList.fullName} · ${input.idType.trim()} ${input.idNumber.trim()}`,
        attemptedName: input.fullName.trim(),
        attemptedIdType: input.idType.trim(),
        attemptedIdNumber: input.idNumber.trim(),
        building: input.building.trim()
      }
    });

    return {
      error: "Please proceed to the guard on duty at the gate to complete your registration."
    };
  }

  // The four AWS-backed checks are independent of each other — none reads the
  // others' result — so they run concurrently. Sequentially they cost the sum
  // of four Rekognition round trips on every submit, which is what made adding
  // the ID-vs-selfie comparison a visible wait at the gate; concurrently the
  // submit costs the slowest one.
  //
  // allSettled, not all: each helper already swallows its own errors and
  // returns its fail-open default, but Promise.all would turn an unforeseen
  // throw in any one of them into a failed submit. A rejected settlement here
  // falls back to that same default, so the fail-open behaviour of each check
  // is preserved exactly.
  //
  // One consequence accepted deliberately: a selfie with no face in it now
  // also pays for the duplicate, red-list, and ID-match comparisons, where
  // before the face-presence check short-circuited them. The global rate-limit
  // ceilings cap that, and it only happens on a submit that was going to be
  // rejected anyway.
  const [facePresenceOutcome, duplicateOutcome, redListFaceOutcome, idFaceOutcome] =
    await Promise.allSettled([
      checkFacePresent(supabase, input.faceImagePath),
      checkDuplicateFace(supabase, input.faceImagePath),
      checkRedListFace(supabase, input.faceImagePath),
      compareIdFace(supabase, input.idImagePath, input.faceImagePath)
    ]);

  const facePresence =
    facePresenceOutcome.status === "fulfilled" ? facePresenceOutcome.value : { present: true };
  const duplicateCheck =
    duplicateOutcome.status === "fulfilled" ? duplicateOutcome.value : { duplicate: false };
  const redListFace =
    redListFaceOutcome.status === "fulfilled"
      ? redListFaceOutcome.value
      : { score: null, entryId: null };
  const idFaceMatch =
    idFaceOutcome.status === "fulfilled" ? idFaceOutcome.value : { matched: false, score: null };

  // Evaluated in the same order as when these ran sequentially, so which
  // message a visitor sees when more than one check objects is unchanged.
  if (!facePresence.present) {
    return { error: "We couldn't detect a face in your face photo. Please go back and retake it." };
  }

  if (duplicateCheck.duplicate) {
    return {
      error:
        "A registration matching your face photo is already active or pending. Please wait for it to be checked out, or check its status if it's yours."
    };
  }

  const { error: insertError } = await supabase.from("visitor_registrations").insert({
    visitor_user_id: userData.user.id,
    full_name: input.fullName.trim(),
    address: input.address.trim(),
    contact_number: normalizePhilippineMobile(input.contactNumber),
    email: input.email.trim(),
    id_type: input.idType.trim(),
    id_number: input.idNumber.trim(),
    id_image_path: input.idImagePath,
    purpose_of_visit: input.purposeOfVisit.trim(),
    other_agenda: input.otherAgenda.trim(),
    building: input.building.trim(),
    accompanying_minors: input.accompanyingMinors,
    consent_accepted: input.consentAccepted,
    ocr_reviewed: true,
    // 'Matched' only on a confident Rekognition match between this selfie and
    // the face on the ID photo. Every other outcome leaves the guard to decide
    // from the two photos on the Pending card.
    face_verification_status: idFaceMatch.matched
      ? FACE_VERIFICATION_MATCHED
      : FACE_VERIFICATION_READY_FOR_GUARD_REVIEW,
    // Kept whether or not it cleared the threshold — a 'Low match — 62%' is
    // more useful to a guard than a bare "not verified", and null genuinely
    // means no comparison produced a score.
    id_face_match_score: idFaceMatch.score,
    face_image_path: input.faceImagePath,
    registration_status: "Pending",
    qr_status: "Inactive",
    checkout_status: "None",
    // Null unless a red-list face photo matched. Surfaced as a warning on the
    // guard's Pending screen, never as an automatic rejection.
    red_list_face_match_score: redListFace.score,
    red_list_face_match_entry_id: redListFace.entryId
  });

  if (insertError) {
    return {
      error:
        insertError.code === UNIQUE_VIOLATION
          ? "This ID already has an active or pending registration. Please wait for it to be checked out, or check its status if it's yours."
          : insertError.message
    };
  }

  return { error: null };
}
