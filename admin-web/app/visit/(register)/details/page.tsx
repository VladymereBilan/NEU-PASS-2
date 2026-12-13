"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { useRegistrationDraft } from "@/lib/registrationDraft";
import { extractIdFields } from "@/lib/idFieldExtraction";
import { getIdNumberFormat, repairOcrIdNumber, validateIdNumber } from "@/lib/idNumberFormats";
import {
  ACCOMPANYING_MINORS_MAX,
  EMAIL_PATTERN,
  ID_TYPE_OPTIONS,
  isValidPhilippineMobile,
  NAME_DIGIT_PATTERN,
  NAME_LETTER_PATTERN,
  normalizePhilippineMobile,
  PURPOSE_OPTIONS
} from "@/lib/visitorRegistrationConstants";
import {
  VisitShell,
  TextField,
  SelectField,
  PrimaryButton,
  SecondaryButton,
  ErrorBanner
} from "@/components/VisitShell";

type FormState = {
  fullName: string;
  address: string;
  contactNumber: string;
  email: string;
  idType: string;
  idDescription: string;
  idNumber: string;
  purpose: string;
  agenda: string;
  accompanyingMinors: string;
};

type FormErrors = Partial<Record<keyof FormState, string>>;
// Only the fields AWS Textract can actually inform — contact number, email,
// and purpose of visit aren't on a valid ID, so they're never touched.
type AutoFilledFields = Partial<Record<"fullName" | "address" | "idType" | "idNumber", boolean>>;

const ID_TYPE_SELECT_OPTIONS = ID_TYPE_OPTIONS.map((option) => ({ value: option, label: option }));

export default function VisitDetailsPage() {
  const router = useRouter();
  const { draft, updateDraft } = useRegistrationDraft();
  const [form, setForm] = useState<FormState>(() => {
    const isOther = draft.idType.startsWith("Other: ");
    return {
      fullName: draft.fullName,
      address: draft.address,
      contactNumber: draft.contactNumber,
      email: draft.email,
      idType: isOther ? "Other" : draft.idType,
      idDescription: isOther ? draft.idType.slice("Other: ".length) : "",
      idNumber: draft.idNumber,
      purpose: draft.purposeOfVisit,
      agenda: draft.otherAgenda,
      // Blank (not "0") is the resting/no-minors state, shown as an "N/A"
      // placeholder — a visitor only ever types something here when they
      // actually have accompanying minors to report.
      accompanyingMinors: draft.accompanyingMinors > 0 ? String(draft.accompanyingMinors) : ""
    };
  });
  const [errors, setErrors] = useState<FormErrors>({});
  const [autoFilled, setAutoFilled] = useState<AutoFilledFields>({});
  const [ocrLoading, setOcrLoading] = useState(false);
  // true only when Textract successfully scanned the photo but
  // extractIdFields() couldn't recognize an ID type keyword or an
  // ID-number-shaped token anywhere in it — i.e. the photo doesn't look like
  // a valid ID at all (a selfie, scenery, a receipt, a book page...), not
  // just "hard to read." A failed/unavailable OCR call (network error,
  // AWS outage) must NOT set this — that's an infrastructure problem, not
  // evidence of a bad photo, so it fails open.
  const [idNotRecognized, setIdNotRecognized] = useState(false);

  useEffect(() => {
    if (!draft.idImagePath) return;

    // No ref-based "already requested" guard here — that would combine badly
    // with React Strict Mode's dev-only mount->cleanup->mount: the guard
    // would block the second (uncancelled) effect run from ever firing its
    // own request, leaving only the first (cancelled) run's fetch in
    // flight — whose result then gets silently dropped by the `cancelled`
    // check below, permanently stuck on "loading". The plain `cancelled`
    // flag alone is the React-docs-recommended pattern and is safe here:
    // it costs one extra duplicate request in dev only, never in production.
    let cancelled = false;
    setOcrLoading(true);

    (async () => {
      const supabase = createClient();
      const { data, error } = await supabase.functions.invoke<{
        success: boolean;
        lines: string[];
      }>("extract-id-text", { body: { idImagePath: draft.idImagePath } });

      if (cancelled) return;
      setOcrLoading(false);
      if (error || !data?.success) return;

      // AWS Textract (DetectDocumentText via the extract-id-text edge
      // function) returns raw text lines with no field labels of its own;
      // extractIdFields() applies best-effort label/keyword heuristics (see
      // that module) to guess Full Name / Address / ID Type / ID Number from
      // them. These are only ever pre-filled *suggestions* — every field
      // stays editable, and nothing here is trusted without the visitor's
      // own confirmation before Continue.
      const extracted = extractIdFields(data.lines);

      // Neither an ID type keyword nor an ID-number-shaped token was found
      // anywhere on the photo — treat it as "this isn't a recognizable ID"
      // rather than merely failing to pre-fill silently.
      if (!extracted.idType && !extracted.idNumber) {
        setIdNotRecognized(true);
        return;
      }
      setIdNotRecognized(false);

      const nextAutoFilled: AutoFilledFields = {};
      setForm((prev) => {
        const next = { ...prev };
        // Only fill a field that's still blank when this response lands —
        // OCR runs in the background while the visitor can already be typing,
        // and a slow response must never clobber input they've entered in
        // the meantime.
        if (extracted.fullName && !prev.fullName.trim()) {
          next.fullName = extracted.fullName;
          nextAutoFilled.fullName = true;
        }
        if (extracted.address && !prev.address.trim()) {
          next.address = extracted.address;
          nextAutoFilled.address = true;
        }
        if (extracted.idType && !prev.idType.trim()) {
          next.idType = extracted.idType;
          next.idDescription = "";
          nextAutoFilled.idType = true;
        }
        if (extracted.idNumber && !prev.idNumber.trim()) {
          // Normalize/repair against whichever ID type we are about to end up
          // with — the one just extracted if it filled the field, otherwise
          // whatever the visitor had already chosen. Textract reads O for 0
          // and S for 5 often enough that pre-filling the raw string would
          // show a visitor an invalid number and ask them to fix a machine's
          // mistake.
          next.idNumber = repairOcrIdNumber(next.idType || prev.idType, extracted.idNumber);
          nextAutoFilled.idNumber = true;
        }
        return next;
      });
      setAutoFilled((prev) => ({ ...prev, ...nextAutoFilled }));
    })();

    return () => {
      cancelled = true;
    };
  }, [draft.idImagePath]);

  const updateField = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => ({ ...prev, [key]: undefined }));
    // Once the visitor edits a field themselves, it's no longer "what the ID
    // said" — drop the auto-filled hint so it doesn't keep claiming a value
    // they just typed came from the photo.
    if (key === "fullName" || key === "address" || key === "idType" || key === "idNumber") {
      setAutoFilled((prev) => ({ ...prev, [key]: false }));
    }
  };

  const validate = (): FormErrors => {
    const nextErrors: FormErrors = {};

    if (!form.fullName.trim()) {
      nextErrors.fullName = "Full Name is required.";
    } else if (!NAME_LETTER_PATTERN.test(form.fullName) || NAME_DIGIT_PATTERN.test(form.fullName)) {
      nextErrors.fullName = "Full Name must contain letters and cannot contain numbers.";
    }
    if (!form.address.trim()) {
      nextErrors.address = "Address is required.";
    } else if (!/[A-Za-zÀ-ÖØ-öø-ÿ]/.test(form.address)) {
      nextErrors.address = "Address must contain letters.";
    }
    if (!form.contactNumber.trim()) {
      nextErrors.contactNumber = "Contact Number is required.";
    } else if (!isValidPhilippineMobile(form.contactNumber)) {
      nextErrors.contactNumber = "Enter a valid PH mobile number (e.g. 09XXXXXXXXX).";
    }
    if (!form.email.trim()) {
      nextErrors.email = "Email Address is required.";
    } else if (!EMAIL_PATTERN.test(form.email.trim())) {
      nextErrors.email = "Enter a valid email address.";
    }
    if (!form.idType.trim()) nextErrors.idType = "ID Type is required.";
    if (form.idType === "Other" && !form.idDescription.trim()) {
      nextErrors.idDescription = "Please specify the type of ID.";
    }
    // Validated against the selected ID type's real format (see
    // lib/idNumberFormats.ts), not one catch-all regex for all 19 types.
    const idNumberCheck = validateIdNumber(
      form.idType === "Other" ? form.idDescription : form.idType,
      form.idNumber
    );
    if (!idNumberCheck.ok) {
      nextErrors.idNumber = idNumberCheck.message;
    }
    if (!form.purpose.trim()) nextErrors.purpose = "Purpose is required.";
    if (form.purpose === "Others" && !form.agenda.trim()) {
      nextErrors.agenda = "Please specify your agenda.";
    }
    const minorsInput = form.accompanyingMinors.trim();
    if (minorsInput) {
      const minorsValue = Number(minorsInput);
      if (!Number.isInteger(minorsValue) || minorsValue < 0 || minorsValue > ACCOMPANYING_MINORS_MAX) {
        nextErrors.accompanyingMinors = `Enter a whole number from 0 to ${ACCOMPANYING_MINORS_MAX}, or leave blank for none.`;
      }
    }

    return nextErrors;
  };

  const retakeIdPhoto = () => {
    updateDraft({ idImagePath: "" });
    router.push("/visit/id");
  };

  const handleSubmit = () => {
    if (idNotRecognized) return;
    const nextErrors = validate();
    setErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return;

    updateDraft({
      fullName: form.fullName.trim(),
      address: form.address.trim(),
      contactNumber: normalizePhilippineMobile(form.contactNumber),
      email: form.email.trim(),
      idType: form.idType === "Other" ? `Other: ${form.idDescription.trim()}` : form.idType.trim(),
      idNumber: form.idNumber.trim(),
      purposeOfVisit: form.purpose.trim(),
      otherAgenda: form.agenda.trim(),
      accompanyingMinors: form.accompanyingMinors.trim() ? Number(form.accompanyingMinors) : 0
    });
    router.push("/visit/face");
  };

  // Changing the ID type changes which format applies, so a number that was
  // valid a moment ago may not be any more (and vice versa). Re-checked
  // immediately rather than waiting for Continue, so the visitor sees the
  // mismatch while they are still looking at the type they just picked.
  const changeIdType = (value: string, description = form.idDescription) => {
    setForm((prev) => ({
      ...prev,
      idType: value,
      idDescription: value === "Other" ? description : ""
    }));
    setAutoFilled((prev) => ({ ...prev, idType: false }));

    setErrors((prev) => {
      const next = { ...prev, idType: undefined, idDescription: undefined };
      if (!form.idNumber.trim()) {
        next.idNumber = undefined;
        return next;
      }
      const check = validateIdNumber(value === "Other" ? description : value, form.idNumber);
      next.idNumber = check.ok ? undefined : check.message;
      return next;
    });
  };

  const idNumberFormat = getIdNumberFormat(
    form.idType === "Other" ? form.idDescription : form.idType
  );

  const hintFor = (key: keyof AutoFilledFields) =>
    autoFilled[key] ? "Matched from your ID — please verify." : undefined;

  return (
    <VisitShell
      step={3}
      title="Your Details"
      subtitle={
        ocrLoading
          ? "Reading your ID photo…"
          : "We've filled in what we could read from your ID — please check it and fill in the rest."
      }
    >
      <div className="space-y-4">
        {idNotRecognized ? (
          <div className="space-y-3">
            <ErrorBanner>
              We couldn&apos;t recognize that photo as a valid ID. Please retake a clear photo of
              your ID.
            </ErrorBanner>
            <SecondaryButton onClick={retakeIdPhoto}>Retake ID Photo</SecondaryButton>
          </div>
        ) : null}
        <TextField
          label="Full Name"
          value={form.fullName}
          onChange={(value) => updateField("fullName", value)}
          placeholder="Juan Dela Cruz"
          error={errors.fullName}
          hint={hintFor("fullName")}
          required
        />
        <TextField
          label="Address"
          value={form.address}
          onChange={(value) => updateField("address", value)}
          placeholder="Full address"
          error={errors.address}
          hint={hintFor("address")}
          required
        />
        <TextField
          label="Contact Number"
          value={form.contactNumber}
          onChange={(value) => updateField("contactNumber", value)}
          placeholder="09xxxxxxxxx"
          type="tel"
          error={errors.contactNumber}
          required
        />
        <TextField
          label="Email Address"
          value={form.email}
          onChange={(value) => updateField("email", value)}
          placeholder="name@email.com"
          type="email"
          error={errors.email}
          required
        />
        <SelectField
          label="ID Type"
          value={form.idType}
          onChange={(value) => changeIdType(value)}
          options={ID_TYPE_SELECT_OPTIONS}
          placeholder="Select ID type"
          error={errors.idType}
          hint={hintFor("idType")}
          required
        />
        {form.idType === "Other" ? (
          <TextField
            label="Specify ID Type"
            value={form.idDescription}
            onChange={(value) => updateField("idDescription", value)}
            placeholder="e.g. Foreign passport or residence permit"
            error={errors.idDescription}
            required
          />
        ) : null}
        <TextField
          label="ID Number"
          value={form.idNumber}
          onChange={(value) => updateField("idNumber", value)}
          placeholder={idNumberFormat?.placeholder ?? "ID number"}
          inputMode={idNumberFormat?.inputMode}
          maxLength={idNumberFormat?.maxLength}
          error={errors.idNumber}
          hint={errors.idNumber ? undefined : hintFor("idNumber") ?? idNumberFormat?.expectation}
          required
        />
        <SelectField
          label="Purpose of Visit"
          value={form.purpose}
          onChange={(value) => {
            updateField("purpose", value);
            if (value !== "Others") updateField("agenda", "");
          }}
          options={PURPOSE_OPTIONS}
          placeholder="Select purpose"
          error={errors.purpose}
          required
        />
        {form.purpose === "Others" ? (
          <TextField
            label="Please specify your agenda"
            value={form.agenda}
            onChange={(value) => updateField("agenda", value)}
            placeholder="Describe your agenda"
            error={errors.agenda}
            required
          />
        ) : null}
        <TextField
          label="Number of Accompanying Minors"
          value={form.accompanyingMinors}
          onChange={(value) => updateField("accompanyingMinors", value)}
          type="number"
          placeholder="N/A"
          error={errors.accompanyingMinors}
        />

        <PrimaryButton onClick={handleSubmit} disabled={idNotRecognized}>
          Continue
        </PrimaryButton>
      </div>
    </VisitShell>
  );
}
