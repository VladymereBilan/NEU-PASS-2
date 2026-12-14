// Mirrors src/types/VisitorRegistration.ts and src/services/FaceVerificationService.ts
// from the root Expo app. admin-web is a separate npm project with no shared
// code between the two (see CLAUDE.md), so these are intentionally duplicated
// rather than imported. Values here must stay in sync with both the root
// app's file (if it's ever revived) and reportStats.ts's own PURPOSE_OPTIONS
// (which only needs the bare value strings for aggregation, not the labels).

export const PURPOSE_OPTIONS = [
  { value: "Inquiries", label: "Inquiries — Open 7:00 AM–6:00 PM" },
  { value: "Enrollment", label: "Enrollment — Open 7:00 AM–5:00 PM" },
  { value: "Tuition Fee Payment", label: "Tuition Fee Payment — Open 7:00 AM–5:00 PM" },
  { value: "Other Payments", label: "Other Payments — Open 7:00 AM–5:00 PM" },
  { value: "Others", label: "Others — Open 7:00 AM–6:00 PM" }
] as const;

// Populated from which physical gate's QR code a visitor scanned
// (?station=SOM/PSB, default MAIN if absent) — never a visitor-editable
// dropdown, so there's no chance of picking the wrong building. See
// app/visit/(register)/page.tsx.
export const BUILDING_OPTIONS = ["SOM", "PSB", "MAIN"] as const;

// Headcount only — deliberately no names field. See CLAUDE.md/project memory:
// capturing named/identified minors was explicitly rejected (Data Privacy
// Act — minors can't consent, and headcount alone covers the real need,
// which is checkout reconciliation, not identity tracking). A visitor types
// this directly (details/page.tsx) rather than picking from a list — blank
// means none/"N/A", so this constant is just the shared upper bound both the
// client-side and server-side (visitorRegistration.ts) validation checks
// against, matching the DB check constraint in
// supabase/visitor-building-minors-migration.sql.
export const ACCOMPANYING_MINORS_MAX = 5;

export const ID_TYPE_OPTIONS = [
  "Philippine National ID (PhilID / ePhilID)",
  "Driver's License",
  "Philippine Passport",
  "UMID",
  "PRC ID",
  "SSS ID",
  "GSIS ID",
  "Voter's ID",
  "Postal ID",
  "Senior Citizen ID",
  "PWD ID",
  "PhilHealth ID",
  "TIN ID",
  "Pag-IBIG ID / Loyalty Card",
  "Company / Employee ID",
  "Barangay ID",
  "QC ID (Quezon City Citizen Card)",
  "Other Government-Issued ID",
  "Other"
] as const;

export const NAME_LETTER_PATTERN = /[A-Za-zÀ-ÖØ-öø-ÿ]/;
export const NAME_DIGIT_PATTERN = /\d/;
export const ID_NUMBER_PATTERN = /^(?=.*\d)[A-Za-z0-9\-\s]+$/;
export const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Accepts 09XXXXXXXXX, 639XXXXXXXXX, or +639XXXXXXXXX — the common ways a
// Philippine mobile number gets typed — after stripPhoneSeparators() has
// already removed any spaces/dashes a visitor typed between groups of
// digits (e.g. "0910 582 7021" or "0910-582-7021"), both of which are
// normal ways to type a PH number and must not be rejected outright.
// Required so the number is actually deliverable by the expiration-reminder
// SMS (send-expiration-reminders edge function) rather than just "non-empty".
export const CONTACT_NUMBER_PATTERN = /^(09\d{9}|\+?639\d{9})$/;

function stripPhoneSeparators(value: string): string {
  return value.replace(/[\s-]/g, "").trim();
}

export function isValidPhilippineMobile(value: string): boolean {
  return CONTACT_NUMBER_PATTERN.test(stripPhoneSeparators(value));
}

// Normalizes any of CONTACT_NUMBER_PATTERN's accepted shapes (spaces/dashes
// included) to 09XXXXXXXXX before it's saved, so the stored value is always
// one canonical format and the SMS-sending edge function never needs to
// re-parse it.
export function normalizePhilippineMobile(value: string): string {
  const stripped = stripPhoneSeparators(value);
  if (/^09\d{9}$/.test(stripped)) return stripped;
  if (/^\+?639\d{9}$/.test(stripped)) return stripped.replace(/^\+?63/, "0");
  return stripped;
}

// The two face_verification_status values a web submission can be stored
// with, mirroring src/services/FaceVerificationService.ts's enum.
//
// 'Matched' is written when the compare-faces edge function scores the
// registration selfie against the face on the ID photo at or above its
// threshold. 'Ready for Guard Review' covers everything else — a low score, no
// detectable face on the ID, an AWS error, a rate limit — and means exactly
// what it says: the guard compares the two photos on the Pending card and
// decides. Neither value ever rejects a registration on its own.
export const FACE_VERIFICATION_MATCHED = "Matched";
export const FACE_VERIFICATION_READY_FOR_GUARD_REVIEW = "Ready for Guard Review";

// Mirrors src/services/QRService.ts exactly. The guard app's checkout
// scanner (app/(guard)/checkout.tsx) calls parseQRValue() on whatever it
// scans and rejects anything whose token doesn't match — a web-issued pass
// must produce byte-for-byte the same JSON shape or a guard's phone can't
// read it.
const VISITOR_QR_TOKEN = "NEU-PASS-PROTOTYPE";

export function buildVisitorQrValue(visitorId: string, visitorPassNumber: string) {
  return JSON.stringify({
    visitorId,
    visitorPassNumber,
    timestamp: new Date().toISOString(),
    token: VISITOR_QR_TOKEN
  });
}

// Mirrors src/services/ExpirationService.ts::getExpirationStatus.
export type ExpirationStatus = "Active" | "Near Expiration" | "Expired";

export function getExpirationStatus(expirationTime: string | null): ExpirationStatus {
  if (!expirationTime) return "Expired";

  const minutesUntil = Math.floor((new Date(expirationTime).getTime() - Date.now()) / 60000);

  if (minutesUntil <= 0) return "Expired";
  if (minutesUntil <= 15) return "Near Expiration";
  return "Active";
}

// --- Gate registration hours (Asia/Manila) -------------------------------
//
// The static QR codes posted at each gate are permanent, so the "the gate is
// closed right now" state has to live in the app rather than in the QR. A
// visitor scanning at 9:00 PM gets a closed screen instead of a registration
// they'd never get approved (no guard is approving at that hour, and the
// pass would be born already expired).
//
// 6:00 PM is the close because it's the latest expiration any purpose can
// get (Inquiries/Others — see PURPOSE_OPTIONS and the approve_visitor RPC);
// there's no purpose whose pass could outlive it. Registration then reopens
// at 7:00 AM, which is also the opening hour every PURPOSE_OPTIONS label
// already advertises.
export const GATE_OPEN_HOUR = 7;
export const GATE_CLOSE_HOUR = 18;
export const GATE_OPEN_LABEL = "7:00 AM";
export const GATE_CLOSE_LABEL = "6:00 PM";

// A visitor's own device clock/timezone can't be trusted to be Manila (and
// the expiration times the approve_visitor RPC writes are computed in
// Asia/Manila server-side), so the hour is read through Intl rather than
// from getHours(). The Philippines has never observed DST, but going
// through the tz database instead of a hardcoded +8 keeps this correct
// without depending on that staying true.
const MANILA_HOUR_MINUTE_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "Asia/Manila",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false
});

export function getManilaHourMinute(now: Date = new Date()): { hour: number; minute: number } {
  const parts = MANILA_HOUR_MINUTE_FORMAT.formatToParts(now);
  const read = (type: "hour" | "minute") =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  // hour12:false still renders midnight as "24" in some engines — normalize
  // so 12:30 AM is hour 0, not hour 24 (which would read as "open").
  return { hour: read("hour") % 24, minute: read("minute") };
}

// Open 7:00 AM through 5:59 PM Manila; closed from 6:00 PM to 6:59 AM.
export function isGateRegistrationOpen(now: Date = new Date()): boolean {
  const { hour } = getManilaHourMinute(now);
  return hour >= GATE_OPEN_HOUR && hour < GATE_CLOSE_HOUR;
}
