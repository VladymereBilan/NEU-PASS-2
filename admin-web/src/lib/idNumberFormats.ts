// Per-ID-type number formats — the single source of truth for the client
// (details/page.tsx), the server (actions/visitorRegistration.ts), and the OCR
// normalization applied to Textract's reading (idFieldExtraction.ts).
//
// Mirrored in SQL by public.is_valid_id_number() — see
// supabase/id-number-format-migration.sql. That function has to encode the same
// shapes; the two are kept in sync by hand, and the migration says so too.
//
// ---------------------------------------------------------------------------
// Sources (verified December 2026, not taken on trust from the revision brief)
// ---------------------------------------------------------------------------
//   PhilID / ePhilID  16 digits (PhilSys Card Number) - philsys.gov.ph
//   Driver's License  1 letter + 10 digits, printed N01-23-456789 - LTO
//   Passport          1 letter + 7 digits, optionally a trailing letter, and
//                     the older 2-letter + 7-digit series - DFA / Wikipedia
//   UMID (CRN)        12 digits, printed ####-#######-#
//   SSS               10 digits, printed ##-#######-#
//   PhilHealth (PIN)  12 digits, printed XX-XXXXXXXXX-X (the official 2-9-1
//                     grouping in PhilHealth's own claim-form guidelines)
//   TIN               9-digit core; BIR documents append a 3- or 5-digit
//                     branch code, so 9, 12 and 14 digits all occur
//   PRC               7 digits (Registration No.)
//   Pag-IBIG (MID)    12 digits, printed 1234-5678-9012
//   GSIS (BP number)  11 digits
//
// Corrections to the formats proposed in the revision brief:
//   - Passport is NOT always letter + 7 digits + letter. The plain 8-character
//     form (one letter + 7 digits) is the standard documented one, so requiring
//     a trailing letter would reject valid passports. All three forms accepted.
//   - TIN is a 9-digit core, not "9-12 digits" generally; 12 and 14 arise only
//     from the appended branch code. 10 and 11 digits are not valid TINs.
//   - "Student ID" from the brief is not one of this system's ID types at all
//     (see ID_TYPE_OPTIONS) — nothing was added for it.
//
// Anything with no public standard that could be verified is left PERMISSIVE on
// purpose: a too-strict rule turns a legitimate visitor away at a physical
// gate, which is worse than accepting a malformed number that a guard will see
// on the ID photo anyway. That covers Postal ID, Voter's ID, Senior Citizen ID,
// PWD ID, Barangay ID, QC ID, company/employee IDs, and both "Other" options.

import { ID_NUMBER_PATTERN } from "./visitorRegistrationConstants";

// A shape describes one accepted layout of the *normalized* value (separators
// stripped, uppercased): "9" is a digit, "A" is a letter.
type Shape = string;

export type IdNumberFormat = {
  shapes: Shape[];
  // Shown in the field when empty — the grouping as printed on the card, so a
  // visitor can compare against what they are holding.
  placeholder: string;
  // What the visitor is told when their entry doesn't match. Phrased as the
  // expectation, not as an error code.
  expectation: string;
  // Soft cap on typed characters. Generous enough for the longest shape plus
  // the separators a visitor might type between groups.
  maxLength: number;
  inputMode: "numeric" | "text";
};

// Keys must match ID_TYPE_OPTIONS in visitorRegistrationConstants.ts exactly.
// A type absent from this map is permissive by design (see the note above).
export const ID_NUMBER_FORMATS: Record<string, IdNumberFormat> = {
  "Philippine National ID (PhilID / ePhilID)": {
    shapes: ["9999999999999999"],
    placeholder: "1234-5678-9012-3456",
    expectation: "A PhilSys Card Number is 16 digits.",
    maxLength: 24,
    inputMode: "numeric"
  },
  "Driver's License": {
    shapes: ["A9999999999"],
    placeholder: "N02-12-123456",
    expectation: "A driver's license number is one letter followed by 10 digits, like N02-12-123456.",
    maxLength: 16,
    inputMode: "text"
  },
  "Philippine Passport": {
    // 8-character (letter + 7 digits), 9-character with a trailing letter, and
    // the older two-letter series. All three are in circulation.
    shapes: ["A9999999", "A9999999A", "AA9999999"],
    placeholder: "P1234567A",
    expectation: "A passport number is a letter followed by 7 digits, sometimes with one more letter at the end.",
    maxLength: 12,
    inputMode: "text"
  },
  UMID: {
    shapes: ["999999999999"],
    placeholder: "1234-1234567-1",
    expectation: "A UMID CRN is 12 digits.",
    maxLength: 20,
    inputMode: "numeric"
  },
  "PRC ID": {
    shapes: ["9999999"],
    placeholder: "1234567",
    expectation: "A PRC registration number is 7 digits.",
    maxLength: 12,
    inputMode: "numeric"
  },
  "SSS ID": {
    shapes: ["9999999999"],
    placeholder: "12-1234567-1",
    expectation: "An SSS number is 10 digits.",
    maxLength: 16,
    inputMode: "numeric"
  },
  "GSIS ID": {
    shapes: ["99999999999"],
    placeholder: "12345678901",
    expectation: "A GSIS business partner number is 11 digits.",
    maxLength: 18,
    inputMode: "numeric"
  },
  "PhilHealth ID": {
    shapes: ["999999999999"],
    placeholder: "12-123456789-1",
    expectation: "A PhilHealth number is 12 digits.",
    maxLength: 20,
    inputMode: "numeric"
  },
  "TIN ID": {
    // 9-digit core, plus the 3- or 5-digit branch code BIR documents append.
    shapes: ["999999999", "999999999999", "99999999999999"],
    placeholder: "123-456-789-000",
    expectation: "A TIN is 9 digits, or 12 to 14 with the branch code.",
    maxLength: 20,
    inputMode: "numeric"
  },
  "Pag-IBIG ID / Loyalty Card": {
    shapes: ["999999999999"],
    placeholder: "1234-5678-9012",
    expectation: "A Pag-IBIG MID number is 12 digits.",
    maxLength: 20,
    inputMode: "numeric"
  }
};

// Letters an OCR pass commonly reads in place of a digit, and the reverse.
// Applied ONLY at positions the matched shape expects that character class —
// blanket substitution would corrupt a legitimately alphabetic character (the
// "S" in a company ID, say) just because a digit was expected elsewhere.
const LETTER_TO_DIGIT: Record<string, string> = {
  O: "0",
  Q: "0",
  D: "0",
  I: "1",
  L: "1",
  Z: "2",
  S: "5",
  G: "6",
  T: "7",
  B: "8"
};

const DIGIT_TO_LETTER: Record<string, string> = {
  "0": "O",
  "1": "I",
  "2": "Z",
  "5": "S",
  "6": "G",
  "8": "B"
};

// Strips every separator a visitor (or a card's own printing) might use and
// uppercases what's left. Validation always runs against this, so typing
// "12 345678901 2" instead of "12-345678901-2" is never an error.
export function normalizeIdNumber(value: string): string {
  return (value ?? "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

export function getIdNumberFormat(idType: string): IdNumberFormat | null {
  return ID_NUMBER_FORMATS[(idType ?? "").trim()] ?? null;
}

function matchesShape(normalized: string, shape: Shape): boolean {
  if (normalized.length !== shape.length) return false;

  for (let index = 0; index < shape.length; index++) {
    const character = normalized[index];
    const isDigit = character >= "0" && character <= "9";
    const isAlpha = character >= "A" && character <= "Z";

    if (shape[index] === "9" && !isDigit) return false;
    if (shape[index] === "A" && !isAlpha) return false;
  }

  return true;
}

// Rewrites characters that are in the wrong class for a shape of the same
// length, using only the confusion pairs above. Returns null when the result
// still wouldn't match, so a caller never gets a half-corrected string.
function correctToShape(normalized: string, shape: Shape): string | null {
  if (normalized.length !== shape.length) return null;

  let corrected = "";
  for (let index = 0; index < shape.length; index++) {
    const character = normalized[index];
    const isDigit = character >= "0" && character <= "9";
    const isAlpha = character >= "A" && character <= "Z";

    if (shape[index] === "9") {
      if (isDigit) corrected += character;
      else if (isAlpha && LETTER_TO_DIGIT[character]) corrected += LETTER_TO_DIGIT[character];
      else return null;
    } else {
      if (isAlpha) corrected += character;
      else if (isDigit && DIGIT_TO_LETTER[character]) corrected += DIGIT_TO_LETTER[character];
      else return null;
    }
  }

  return matchesShape(corrected, shape) ? corrected : null;
}

// Best-effort repair of an OCR reading, used only to decide what to PRE-FILL.
// Returns the input unchanged when it already validates, when the ID type has
// no known format, or when no single confusion-pair correction makes it valid —
// the visitor then sees exactly what was read and corrects it themselves, which
// is the behaviour that matters: nothing here is ever trusted without their
// confirmation.
export function repairOcrIdNumber(idType: string, value: string): string {
  const format = getIdNumberFormat(idType);
  const normalized = normalizeIdNumber(value);
  if (!format || !normalized) return value;

  if (format.shapes.some((shape) => matchesShape(normalized, shape))) return value;

  for (const shape of format.shapes) {
    const corrected = correctToShape(normalized, shape);
    if (corrected) return corrected;
  }

  return value;
}

export type IdNumberValidation =
  | { ok: true; normalized: string }
  | { ok: false; message: string };

// The one validator used by the client and the server alike.
export function validateIdNumber(idType: string, value: string): IdNumberValidation {
  const raw = (value ?? "").trim();
  if (!raw) return { ok: false, message: "ID Number is required." };

  const normalized = normalizeIdNumber(raw);
  if (!normalized) {
    return { ok: false, message: "ID Number must contain letters or numbers." };
  }

  const format = getIdNumberFormat(idType);

  // No verified public standard for this ID type — fall back to the generic
  // rule this field has always used. Deliberately permissive; see the module
  // header for why.
  if (!format) {
    return ID_NUMBER_PATTERN.test(raw)
      ? { ok: true, normalized }
      : { ok: false, message: "ID Number must contain numbers and may also contain letters." };
  }

  if (format.shapes.some((shape) => matchesShape(normalized, shape))) {
    return { ok: true, normalized };
  }

  return { ok: false, message: format.expectation };
}
