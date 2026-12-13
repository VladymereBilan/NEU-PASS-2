-- Audit trigger enrichment (2026-12-13) — completes item 6.
--
-- Run after supabase/audit-log-details-migration.sql (reason/details columns)
-- and supabase/red-list-migration.sql (red_list_face_match_score, read below).
--
-- The pre-enrichment source of this function is kept verbatim at
-- supabase/backup/log_visitor_registration_change.before.sql, together with the
-- trigger definition it was bound to. That file is the rollback.
--
-- WHAT WAS WRONG
--
-- Every application-written audit row carries a reason and a details object
-- (see admin-web/src/lib/auditLog.ts), but the rows written by this trigger —
-- which is every visitor lifecycle event there is — carried neither, so they
-- expanded to "No additional details" in the console. Two further gaps showed
-- up once the live definition could actually be read:
--
--   1. The trigger was AFTER UPDATE ONLY. The initial registration was never
--      audited at all. There was no row to enrich — there was a row missing.
--      It is added here, which is why the trigger is rebound to
--      AFTER INSERT OR UPDATE at the bottom of this file.
--
--   2. The actor fallback chain was username -> email -> 'system'. An
--      anonymous visitor session has neither, so a visitor's own submission
--      would have been attributed to 'system' — indistinguishable from pg_cron.
--      Visitors now label as 'visitor (self-registered)'.
--
-- WHAT 'system' STILL MEANS
--
-- pg_cron (expire_stale_pending_registrations, the daily 7:00 AM reset) runs
-- with no session, so auth.uid() is null and actor_label stays 'system' — that
-- is deliberate and is checked first, before any profile lookup. A cron
-- rejection also carries the real reason, because that RPC writes its sentence
-- into rejection_reason and the Rejected branch below reads it.
--
-- DETAILS SHAPE
--
-- { targetLabel, before, after } with camelCase field keys, matching
-- auditLog.ts and log_checkout_override so the Audit Logs accordion renders
-- all three writers identically (humanizeKey turns 'qrStatus' into
-- 'Qr Status'; a null value renders as '-', which is what makes an
-- insert's empty `before` read correctly as "there was nothing before").
--
-- Enum values are compared as ::text throughout rather than by casting the
-- literal to the enum type, so adding a value to any of these enums later
-- cannot turn this function into a deploy-time error.
--
-- One behaviour deliberately NOT changed: a checkout still writes TWO rows,
-- because complete_checkout moves registration_status and checkout_status in
-- the same UPDATE and each is logged. Collapsing them would rewrite an action
-- vocabulary that 58 existing rows already use. The two now carry different
-- details, so they read as two facets of one event rather than a duplicate.

create or replace function public.log_visitor_registration_change()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_actor_label text;
  v_actor_type  account_type;
  v_target      text;
  v_action      text;
  v_reason      text;
  v_before      jsonb;
  v_after       jsonb;
begin
  -- Actor. The null-uid check comes first: pg_cron has no session, and must
  -- stay 'system' without a profile lookup that would find nothing anyway.
  if auth.uid() is null then
    v_actor_label := 'system';
  else
    select coalesce(nullif(btrim(p.username), ''), nullif(btrim(p.email), '')),
           p.account_type
      into v_actor_label, v_actor_type
    from profiles p
    where p.id = auth.uid();

    v_actor_label := coalesce(
      v_actor_label,
      case when v_actor_type::text = 'visitor' then 'visitor (self-registered)' end,
      'system'
    );
  end if;

  -- Same label shape as log_checkout_override, so one visitor reads the same
  -- in every audit row regardless of which writer produced it. The pass number
  -- is null until approval, in which case this is just the name.
  v_target := nullif(
    concat_ws(' · ', nullif(btrim(new.full_name), ''), new.visitor_pass_number),
    ''
  );

  -- ------------------------------------------------------------------ INSERT
  -- A new registration. `old` must not be touched in this branch at all:
  -- PL/pgSQL raises "record old is not assigned yet" on an INSERT firing, which
  -- is exactly why the pre-enrichment function could never have been bound to
  -- INSERT in the first place.
  if tg_op = 'INSERT' then
    insert into audit_logs (
      action, actor_id, actor_label, target_type, target_id, reason, details
    )
    values (
      'Visitor registration submitted',
      auth.uid(),
      v_actor_label,
      'visitor_registration',
      new.id,
      'Submitted through the public visitor registration flow at the '
        || coalesce(nullif(btrim(new.building), ''), 'MAIN') || ' gate.',
      jsonb_build_object('targetLabel', v_target)
        -- No `before` key: nothing preceded the row. The accordion renders the
        -- after column against empty cells, which is the honest picture.
        || jsonb_build_object('after', jsonb_strip_nulls(jsonb_build_object(
             'registrationStatus',    new.registration_status::text,
             'building',              new.building,
             'purposeOfVisit',        new.purpose_of_visit::text,
             'idType',                new.id_type,
             'accompanyingMinors',    new.accompanying_minors,
             'qrStatus',              new.qr_status::text,
             -- Present only when the red-list face check actually flagged this
             -- submission, so an ordinary registration carries no empty key.
             'redListFaceMatchScore', new.red_list_face_match_score
           )))
    );

    return new;
  end if;

  -- ------------------------------------------------------------------ UPDATE
  if old.registration_status is distinct from new.registration_status then
    -- Action strings are unchanged from the pre-enrichment function. 58 rows
    -- already use this vocabulary and the console search targets it.
    v_action := 'Visitor registration ' || lower(new.registration_status::text);

    if new.registration_status::text = 'Active' then
      v_reason := 'Approved at the gate after the guard compared the ID photo with the face photo.';
      v_before := jsonb_build_object(
        'registrationStatus', old.registration_status::text,
        'qrStatus',           old.qr_status::text,
        'visitorPassNumber',  old.visitor_pass_number,
        'timeIn',             to_char(old.time_in at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI'),
        'expirationTime',     to_char(old.expiration_time at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI')
      );
      v_after := jsonb_build_object(
        'registrationStatus', new.registration_status::text,
        'qrStatus',           new.qr_status::text,
        'visitorPassNumber',  new.visitor_pass_number,
        'timeIn',             to_char(new.time_in at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI'),
        'expirationTime',     to_char(new.expiration_time at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI')
      );

    elsif new.registration_status::text = 'Rejected' then
      -- The real why, typed by the guard through reject_visitor(uuid, text) or
      -- written by the daily reset RPC. The one-argument reject_visitor(uuid)
      -- overload sets no reason, hence the fallback.
      v_reason := coalesce(
        nullif(btrim(new.rejection_reason), ''),
        'No reason was recorded with this rejection.'
      );
      v_before := jsonb_build_object(
        'registrationStatus', old.registration_status::text,
        'qrStatus',           old.qr_status::text
      );
      v_after := jsonb_build_object(
        'registrationStatus', new.registration_status::text,
        'qrStatus',           new.qr_status::text
      );

    elsif new.registration_status::text = 'Completed' then
      v_reason := 'Visit closed when the guard completed the checkout.';
      v_before := jsonb_build_object(
        'registrationStatus', old.registration_status::text,
        'timeOut',            to_char(old.time_out at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI')
      );
      v_after := jsonb_build_object(
        'registrationStatus', new.registration_status::text,
        'timeOut',            to_char(new.time_out at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI')
      );

    else
      -- Any status added to the enum later still gets a before/after rather
      -- than silently logging an action with no detail.
      v_reason := null;
      v_before := jsonb_build_object('registrationStatus', old.registration_status::text);
      v_after  := jsonb_build_object('registrationStatus', new.registration_status::text);
    end if;

    insert into audit_logs (
      action, actor_id, actor_label, target_type, target_id, reason, details
    )
    values (
      v_action, auth.uid(), v_actor_label, 'visitor_registration', new.id, v_reason,
      jsonb_build_object('targetLabel', v_target, 'before', v_before, 'after', v_after)
    );
  end if;

  if old.checkout_status is distinct from new.checkout_status then
    v_action := 'Checkout ' || lower(new.checkout_status::text);

    -- The guard no longer records a verdict by hand (item 7), so the stored
    -- status says how the checkout was actually closed. 'Manual Review' means
    -- the override path was used; the guard's typed justification for it is a
    -- separate audit row written by log_checkout_override, which is why this
    -- reason points at it instead of inventing one.
    v_reason := case
      when new.face_checkout_verification_status::text = 'Matched'
        then 'Face verification matched at checkout.'
      when new.face_checkout_verification_status::text = 'Manual Review'
        then 'Completed without a face match. See the separate "Checkout completed without face verification" entry for the guard''s reason.'
      when new.checkout_status::text = 'Completed'
        then 'Checkout completed by the guard on duty.'
      else null
    end;

    v_before := jsonb_build_object(
      'checkoutStatus',           old.checkout_status::text,
      'qrStatus',                 old.qr_status::text,
      'timeOut',                  to_char(old.time_out at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI'),
      'faceCheckoutVerification', old.face_checkout_verification_status::text
    );
    v_after := jsonb_build_object(
      'checkoutStatus',           new.checkout_status::text,
      'qrStatus',                 new.qr_status::text,
      'timeOut',                  to_char(new.time_out at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI'),
      'faceCheckoutVerification', new.face_checkout_verification_status::text
    );

    insert into audit_logs (
      action, actor_id, actor_label, target_type, target_id, reason, details
    )
    values (
      v_action, auth.uid(), v_actor_label, 'visitor_registration', new.id, v_reason,
      jsonb_build_object('targetLabel', v_target, 'before', v_before, 'after', v_after)
    );
  end if;

  return new;
end;
$function$;

-- Rebound to also fire on INSERT. Dropped and recreated rather than altered:
-- a trigger's event list cannot be changed in place.
drop trigger if exists trg_log_visitor_registration_change on public.visitor_registrations;

create trigger trg_log_visitor_registration_change
  after insert or update on public.visitor_registrations
  for each row execute function public.log_visitor_registration_change();
