-- Registration-time facial verification (2026-12-14).
--
-- The panel's finding was that checkout takes too long for a departing
-- visitor. Facial verification moves from checkout to registration: the
-- selfie captured at /visit/face is compared against the face printed on the
-- ID photo captured one step earlier, so the visitor is photographed once and
-- checkout becomes a QR scan plus the guard's own look at the registered
-- selfie on screen.
--
-- Two changes, both small, because most of this is application code:
--
--   1. id_face_match_score — where the registration-time similarity is kept,
--      so the guard's Pending card can state the result and so the score is
--      part of the record rather than a transient API response.
--   2. log_checkout_override's EXECUTE grant is revoked. The function and
--      every row it has already written stay exactly as they are.
--
-- NOT changed, deliberately:
--
--   * face_checkout_verification_status (and its enum) stay. Rows written
--     before this change carry real checkout-time verdicts, and
--     log_visitor_registration_change reads the column. New checkouts write
--     NULL — no automated comparison runs at checkout any more, so recording
--     'Matched' would assert a check that never happened. complete_checkout
--     already accepts NULL for p_face_status and the audit trigger already
--     falls through to 'Checkout completed by the guard on duty.' for a NULL,
--     so neither needed touching.
--   * log_visitor_registration_change is not re-emitted to log the new score.
--     Adding one key to its INSERT branch would mean restating 150 lines of a
--     function whose live definition is the source of truth, and the score is
--     on the registration row either way.

-- 1. The registration-time similarity score ------------------------------
--
-- numeric and nullable, mirroring red_list_face_match_score. NULL means no
-- score exists: the comparison errored, was rate-limited, found no face on
-- the ID, or the row predates this change. It is never a substitute for
-- face_verification_status, which is what the guard screen branches on.
alter table public.visitor_registrations
  add column if not exists id_face_match_score numeric;

alter table public.visitor_registrations
  drop constraint if exists visitor_registrations_id_face_match_score_range;

alter table public.visitor_registrations
  add constraint visitor_registrations_id_face_match_score_range
  check (id_face_match_score is null or (id_face_match_score >= 0 and id_face_match_score <= 100));

comment on column public.visitor_registrations.id_face_match_score is
  'AWS Rekognition similarity (0-100) between the registration selfie and the face on the ID photo, from the compare-faces edge function. NULL when no comparison produced a score. A score at or above the function''s threshold is what sets face_verification_status to ''Matched''; anything else leaves ''Ready for Guard Review''.';

-- 2. Retire the checkout override ----------------------------------------
--
-- log_checkout_override existed for exactly one caller: the guard's "Complete
-- Without Face Verification" escalation, which was the documented way out of
-- a failed checkout-time comparison. There is no checkout-time comparison to
-- fail any more, so the escalation is gone from the app and nothing calls
-- this.
--
-- The function is KEPT: the audit rows it wrote remain, the Audit Logs
-- console still renders their action string, and dropping/recreating a
-- SECURITY DEFINER function is more risk than leaving one in place. But it
-- stays callable by no one — an unused SECURITY DEFINER RPC that any guard
-- session could still invoke is a way to write an audit row describing an
-- event that cannot occur. Re-granting is one statement if the panel ever
-- reverses this design.
revoke all on function public.log_checkout_override(p_id uuid, p_reason text)
  from public, anon, authenticated;
