-- Per-ID-type ID number format validation (2026-12-13).
--
-- Run this once in the Supabase SQL Editor for the connected project.
--
-- Third copy of the same rule set, on purpose, each at a different layer:
--   1. admin-web/src/lib/idNumberFormats.ts, on the Details step (instant
--      feedback while the visitor is still looking at the field)
--   2. the same module, re-run inside submitVisitorRegistration (the client
--      check is browser JS anyone can skip)
--   3. here (the last line of defence, independent of the application)
--
-- 1 and 2 share one module and cannot disagree. THIS FILE IS MAINTAINED BY
-- HAND against that module — if a format is added or corrected there, change
-- it here too. The shapes below are deliberately written in the same order and
-- with the same comments so the two can be diffed by eye.
--
-- Formats were verified against official sources in December 2026; see the
-- header of idNumberFormats.ts for the source list and for the three
-- corrections made to the originally-proposed formats (passport, TIN, and a
-- "Student ID" type this system does not have).
--
-- Anything with no verifiable public standard is PERMISSIVE on purpose:
-- turning a legitimate visitor away at a physical gate is worse than storing a
-- malformed number that a guard sees on the ID photo anyway.

create or replace function public.is_valid_id_number(
  p_id_type text,
  p_id_number text
)
returns boolean
language sql
immutable
-- IMMUTABLE and no table access, which is what makes it usable in the CHECK
-- constraint below. Keep it that way: a CHECK calling a function that reads
-- tables is not something Postgres can guarantee.
set search_path to 'public'
as $function$
  with normalized as (
    -- Same normalization as normalizeIdNumber() in idNumberFormats.ts, and as
    -- the red list's id_number_normalized generated column: strip every
    -- separator, uppercase the rest. A visitor typing "12 345678901 2"
    -- instead of "12-345678901-2" must never be an error.
    select upper(regexp_replace(coalesce(p_id_number, ''), '[^A-Za-z0-9]', '', 'g')) as v
  )
  select case btrim(coalesce(p_id_type, ''))

    -- 16 digits (PhilSys Card Number)
    when 'Philippine National ID (PhilID / ePhilID)' then v ~ '^[0-9]{16}$'

    -- 1 letter + 10 digits, printed N01-23-456789
    when 'Driver''s License' then v ~ '^[A-Z][0-9]{10}$'

    -- 1 letter + 7 digits, optionally a trailing letter; plus the older
    -- 2-letter + 7-digit series. All three are in circulation, so requiring
    -- the trailing letter would reject valid passports.
    when 'Philippine Passport' then v ~ '^([A-Z][0-9]{7}[A-Z]?|[A-Z]{2}[0-9]{7})$'

    -- 12 digits (CRN), printed ####-#######-#
    when 'UMID' then v ~ '^[0-9]{12}$'

    -- 7 digits (Registration No.)
    when 'PRC ID' then v ~ '^[0-9]{7}$'

    -- 10 digits, printed ##-#######-#
    when 'SSS ID' then v ~ '^[0-9]{10}$'

    -- 11 digits (BP number)
    when 'GSIS ID' then v ~ '^[0-9]{11}$'

    -- 12 digits (PIN), printed XX-XXXXXXXXX-X
    when 'PhilHealth ID' then v ~ '^[0-9]{12}$'

    -- 9-digit core; BIR documents append a 3- or 5-digit branch code
    when 'TIN ID' then v ~ '^([0-9]{9}|[0-9]{12}|[0-9]{14})$'

    -- 12 digits (MID), printed 1234-5678-9012
    when 'Pag-IBIG ID / Loyalty Card' then v ~ '^[0-9]{12}$'

    -- Every other type (Postal ID, Voter's ID, Senior Citizen ID, PWD ID,
    -- Barangay ID, QC ID, company/employee IDs, and both "Other" options,
    -- which arrive as 'Other: <free text>'): no verified public standard, so
    -- the generic rule only — at least one digit, letters/digits/dashes/spaces
    -- allowed. Mirrors ID_NUMBER_PATTERN.
    else v ~ '[0-9]' and v ~ '^[A-Z0-9]+$'
  end
  from normalized;
$function$;

comment on function public.is_valid_id_number(text, text) is
  'Validates an ID number against the real format of its ID type. Hand-maintained mirror of admin-web/src/lib/idNumberFormats.ts — update both together. Permissive for ID types with no verified public standard.';

-- NOT VALID is the important part: the constraint governs every INSERT and
-- UPDATE from here on, but Postgres does not re-check the rows already in the
-- table. Existing registrations were accepted under the old single catch-all
-- regex and some of them certainly do not satisfy their type's real format —
-- those records must keep displaying correctly, and an audit trail is not
-- something to retroactively invalidate. Do NOT "clean this up" later by
-- running VALIDATE CONSTRAINT; it would fail, and succeeding would be worse.
alter table public.visitor_registrations
  drop constraint if exists visitor_registrations_id_number_format;

alter table public.visitor_registrations
  add constraint visitor_registrations_id_number_format
  check (public.is_valid_id_number(id_type, id_number))
  not valid;
