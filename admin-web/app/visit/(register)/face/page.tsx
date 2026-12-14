"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { createClient } from "@/lib/supabase/client";
import { useRegistrationDraft } from "@/lib/registrationDraft";
import { uploadVisitorImage } from "@/lib/visitorImageUpload";
import { submitVisitorRegistration } from "@/actions/visitorRegistration";
import {
  ACCOMPANYING_MINORS_MAX,
  BUILDING_OPTIONS,
  EMAIL_PATTERN,
  ID_NUMBER_PATTERN,
  ID_TYPE_OPTIONS,
  NAME_DIGIT_PATTERN,
  NAME_LETTER_PATTERN,
  isValidPhilippineMobile
} from "@/lib/visitorRegistrationConstants";
import { VisitShell, PrimaryButton, SecondaryButton, ErrorBanner } from "@/components/VisitShell";
import { Turnstile } from "@/components/Turnstile";

const TURNSTILE_SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

export default function VisitFaceCapturePage() {
  const router = useRouter();
  const { draft, updateDraft, clearDraft } = useRegistrationDraft();
  const [previewUrl, setPreviewUrl] = useState<string>("");
  const [uploading, setUploading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [turnstileToken, setTurnstileToken] = useState("");
  const [turnstileResetKey, setTurnstileResetKey] = useState(0);
  const [detectLoading, setDetectLoading] = useState(false);
  // true only when Rekognition successfully scanned the photo and found no
  // face at all — the same "fails open on a service error, blocks on a
  // confident negative" pattern as the ID step's OCR gate.
  const [noFaceDetected, setNoFaceDetected] = useState(false);

  // The local preview blob only lives in this page's state — after going
  // back a step or reloading, the photo is still uploaded (its path survives
  // in the draft) but the preview box would be empty next to a "Retake"
  // button, looking like the photo was lost. Re-show it from Storage.
  useEffect(() => {
    if (!draft.faceImagePath || previewUrl) return;
    let cancelled = false;
    void createClient()
      .storage.from("visitor-faces")
      .createSignedUrl(draft.faceImagePath, 300)
      .then(({ data }) => {
        if (!cancelled && data?.signedUrl) setPreviewUrl(data.signedUrl);
      });
    return () => {
      cancelled = true;
    };
  }, [draft.faceImagePath, previewUrl]);

  useEffect(() => {
    if (!draft.faceImagePath) {
      // Retake while a check was still in flight cancels that check below —
      // clear the loading flag here too, or it stays stuck on until the next
      // photo finishes uploading.
      setDetectLoading(false);
      return;
    }

    // Same Strict-Mode-safe pattern as the ID step's OCR effect (see
    // details/page.tsx) — no "already requested" ref guard, since
    // that would leave the second (uncancelled) dev-mode run's request
    // permanently stuck on "loading" if the first (cancelled) run's result
    // is dropped.
    let cancelled = false;
    setDetectLoading(true);

    (async () => {
      const supabase = createClient();
      const { data, error: invokeError } = await supabase.functions.invoke<{
        success: boolean;
        faceCount: number;
      }>("detect-face", { body: { faceImagePath: draft.faceImagePath } });

      if (cancelled) return;
      setDetectLoading(false);
      if (invokeError || !data?.success) return;

      setNoFaceDetected(data.faceCount === 0);
    })();

    return () => {
      cancelled = true;
    };
  }, [draft.faceImagePath]);

  // Clearing the draft here (rather than right before the router.push below)
  // matters: router.push to /visit/status is an async client-side navigation,
  // but clearing the draft is a synchronous context update. If we cleared it
  // before the push resolved, the still-mounted (register) layout's
  // ConsentGuard would see consentAccepted flip to false while the URL was
  // still /visit/face and redirect back to /visit (step 1) — even though the
  // registration row was already inserted and visible to the guard. Deferring
  // the clear to unmount means it only runs once React actually swaps this
  // page out, by which point ConsentGuard's own effect isn't re-evaluated.
  const submittedRef = useRef(false);
  useEffect(() => {
    return () => {
      if (submittedRef.current) clearDraft();
    };
  }, [clearDraft]);

  const handleFileSelected = async (file: File | undefined) => {
    if (!file) return;
    setError("");
    setPreviewUrl(URL.createObjectURL(file));
    setUploading(true);

    try {
      const path = await uploadVisitorImage("visitor-faces", file);
      updateDraft({ faceImagePath: path });
    } catch (uploadError) {
      setError(
        uploadError instanceof Error
          ? uploadError.message
          : "Unable to upload your face photo. Please try again."
      );
      setPreviewUrl("");
    } finally {
      setUploading(false);
    }
  };

  const retake = () => {
    setPreviewUrl("");
    updateDraft({ faceImagePath: "" });
    setNoFaceDetected(false);
  };

  const handleSubmit = async () => {
    // Defense in depth against direct/URL navigation past earlier steps
    // (e.g. consent -> /visit/id -> /visit/face): ConsentGuard only checks
    // that consent was accepted, not that the details step was completed, so
    // re-validate everything that step requires before inserting.
    const hasValidDetails =
      draft.fullName.trim() &&
      NAME_LETTER_PATTERN.test(draft.fullName) &&
      !NAME_DIGIT_PATTERN.test(draft.fullName) &&
      draft.address.trim() &&
      /[A-Za-zÀ-ÖØ-öø-ÿ]/.test(draft.address) &&
      draft.contactNumber.trim() &&
      isValidPhilippineMobile(draft.contactNumber) &&
      draft.email.trim() &&
      EMAIL_PATTERN.test(draft.email.trim()) &&
      draft.idType.trim() &&
      ((ID_TYPE_OPTIONS as readonly string[]).includes(draft.idType.trim()) ||
        (draft.idType.startsWith("Other: ") && draft.idType.slice("Other: ".length).trim().length > 0)) &&
      draft.idNumber.trim() &&
      ID_NUMBER_PATTERN.test(draft.idNumber.trim()) &&
      draft.purposeOfVisit.trim() &&
      (draft.purposeOfVisit !== "Others" || draft.otherAgenda.trim()) &&
      (BUILDING_OPTIONS as readonly string[]).includes(draft.building) &&
      Number.isInteger(draft.accompanyingMinors) &&
      draft.accompanyingMinors >= 0 &&
      draft.accompanyingMinors <= ACCOMPANYING_MINORS_MAX;

    if (!hasValidDetails) {
      router.replace("/visit/details");
      return;
    }
    if (!draft.idImagePath) {
      setError("Missing ID photo. Please go back and capture your ID.");
      return;
    }
    if (!draft.faceImagePath) {
      setError("Please capture or upload a face photo before submitting.");
      return;
    }
    if (detectLoading) {
      setError("Still checking your photo — please wait a moment and try again.");
      return;
    }
    if (noFaceDetected) {
      setError("We couldn't detect a face in that photo. Please retake it.");
      return;
    }
    if (TURNSTILE_SITE_KEY && !turnstileToken) {
      setError("Please complete the verification check before submitting.");
      return;
    }

    setSubmitting(true);
    setError("");

    // All fields are re-validated server-side in submitVisitorRegistration
    // before the insert — this client-side hasValidDetails check above is
    // only for UX (route back to the right step), not a security boundary.
    let submitError: string | null;
    try {
      ({ error: submitError } = await submitVisitorRegistration({
        fullName: draft.fullName,
        address: draft.address,
        contactNumber: draft.contactNumber,
        email: draft.email,
        idType: draft.idType,
        idNumber: draft.idNumber,
        idImagePath: draft.idImagePath,
        purposeOfVisit: draft.purposeOfVisit,
        otherAgenda: draft.otherAgenda,
        building: draft.building,
        accompanyingMinors: draft.accompanyingMinors,
        consentAccepted: draft.consentAccepted,
        faceImagePath: draft.faceImagePath,
        turnstileToken
      }));
    } catch {
      // The action itself rejected (dropped connection, server timeout) —
      // without this the button would stay on "Submitting…" forever.
      submitError = "Unable to reach the server. Please check your connection and try again.";
    }

    if (submitError) {
      setError(submitError);
      setSubmitting(false);
      // Turnstile tokens are single-use — force a fresh widget/token before
      // the visitor can retry, rather than resubmitting an already-spent one.
      setTurnstileToken("");
      setTurnstileResetKey((value) => value + 1);
      return;
    }

    submittedRef.current = true;
    router.push("/visit/status");
  };

  return (
    <VisitShell
      step={4}
      title="Capture Your Face"
      subtitle="This photo is matched automatically against the face on your ID."
    >
      <div className="space-y-4">
        <div className="flex h-48 items-center justify-center overflow-hidden rounded-2xl border border-dashed border-emerald-500/25 bg-white/5">
          {previewUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={previewUrl} alt="Captured face" className="h-full w-full object-cover" />
          ) : (
            <span className="text-sm text-gray-500">Face photo preview</span>
          )}
        </div>

        {/* The point the panel asked to be made plain: one photo, taken once.
            Said on the step where the photo is actually taken, because this is
            where a visitor would otherwise brace for another one at the exit. */}
        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4">
          <p className="text-sm font-semibold text-emerald-300">You only do this once</p>
          <p className="mt-1 text-sm leading-relaxed text-gray-400">
            This photo is matched to the face on the ID you just photographed. You will not need
            another photo at checkout — the guard checks you out by scanning your pass.
          </p>
        </div>

        {uploading ? <p className="text-sm text-gray-400">Uploading…</p> : null}
        {detectLoading ? <p className="text-sm text-gray-400">Checking your photo…</p> : null}
        {noFaceDetected ? (
          <ErrorBanner>
            We couldn&apos;t detect a face in that photo. Please retake it, making sure your face
            is clearly visible and well-lit.
          </ErrorBanner>
        ) : null}
        {error ? <ErrorBanner>{error}</ErrorBanner> : null}

        {draft.faceImagePath ? (
          <SecondaryButton onClick={retake}>Retake Photo</SecondaryButton>
        ) : (
          <label className="block cursor-pointer">
            <span className="sr-only">Capture face photo</span>
            <input
              type="file"
              accept="image/*"
              capture="user"
              className="hidden"
              onChange={(event) => handleFileSelected(event.target.files?.[0])}
            />
            <div className="w-full rounded-xl border border-emerald-500/20 bg-white/5 px-4 py-3.5 text-center text-base font-bold text-white transition hover:border-emerald-400 hover:bg-emerald-500/10">
              Open Camera
            </div>
          </label>
        )}

        {TURNSTILE_SITE_KEY ? (
          <Turnstile
            key={turnstileResetKey}
            siteKey={TURNSTILE_SITE_KEY}
            onToken={setTurnstileToken}
            onExpire={() => setTurnstileToken("")}
          />
        ) : null}

        <PrimaryButton
          onClick={handleSubmit}
          disabled={
            uploading ||
            detectLoading ||
            submitting ||
            noFaceDetected ||
            (Boolean(TURNSTILE_SITE_KEY) && !turnstileToken)
          }
        >
          {submitting ? "Submitting…" : "Submit for Guard Verification"}
        </PrimaryButton>
      </div>
    </VisitShell>
  );
}
