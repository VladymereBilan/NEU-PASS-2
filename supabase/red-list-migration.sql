-- Red list (2026-12-13).
--
-- Run this once in the Supabase SQL Editor for the connected project.
-- Depends on supabase/audit-log-details-migration.sql having been applied
-- first (red-list add/remove write audit rows carrying a reason).
--
-- A list of visitors who must not be admitted. Admins manage it; guards read
-- it so a flagged visitor is obvious on the Pending screen; visitors can
-- neither read it nor learn they are on it (the public registration flow is
-- checked server-side with the service_role key, so the list is never exposed
-- to a visitor's session).
--
-- Entries are never deleted. "Removing" someone sets removed_at /
-- removed_by / removal_reason, so both the original listing and the decision
-- to lift it stay on the record, matching how a rejected registration is kept
-- rather than purged.

create table if not exists public.visitor_red_list (
  id uuid primary key default gen_random_uuid(),

  -- Captured as plain text rather than a foreign key to visitor_registrations.
  -- The registration a person was found through can be purged by the monthly
  -- archive, and the red list has to outlive it — the list is about a person,
  -- not about one visit.
  full_name text not null,
  id_type text not null,
  id_number text not null,

  -- Match key. Stripping punctuation and case means "12-345678901-2",
  -- "12 345678901 2" and "123456789012" are all the same ID. Generated and
  -- stored so the index below is usable and the normalization can never drift
  -- between the writer and the reader.
  id_number_normalized text generated always as (
    upper(regexp_replace(id_number, '[^A-Za-z0-9]', '', 'g'))
  ) stored,

  -- A *copy* of the visitor's face photo, taken when the entry was created,
  -- at a red-list/ prefix inside the existing visitor-faces bucket. It must be
  -- a copy: the monthly-archive function deletes the storage objects belonging
  -- to the registration rows it purges, so pointing at the original path would
  -- leave a dangling reference after the first archive run. Null when the
  -- entry was added without a face photo available.
  face_image_path text,

  reason text not null,
  added_by uuid references auth.users (id) on delete set null,
  added_by_label text not null,
  created_at timestamptz not null default now(),

  removed_at timestamptz,
  removed_by uuid references auth.users (id) on delete set null,
  removed_by_label text,
  removal_reason text,

  constraint visitor_red_list_reason_not_blank check (btrim(reason) <> ''),
  constraint visitor_red_list_name_not_blank check (btrim(full_name) <> ''),
  constraint visitor_red_list_id_number_not_blank check (btrim(id_number) <> ''),

  -- A removal is only meaningful with its reason, and a reason without a
  -- removal timestamp would make an active entry look lifted. Both or neither.
  constraint visitor_red_list_removal_paired check (
    (removed_at is null and removal_reason is null)
    or (removed_at is not null and btrim(coalesce(removal_reason, '')) <> '')
  )
);

-- One *active* entry per ID. A previously-removed entry for the same ID does
-- not block re-listing the person later, which is why this is partial.
create unique index if not exists visitor_red_list_active_id_key
  on public.visitor_red_list (id_type, id_number_normalized)
  where removed_at is null;

-- The lookup the public registration flow does on every submit: match by
-- normalized ID number alone, independent of the ID type label. See
-- admin-web/src/actions/visitorRegistration.ts for why the type is not part
-- of the enforcement key.
create index if not exists visitor_red_list_active_number_idx
  on public.visitor_red_list (id_number_normalized)
  where removed_at is null;

-- Name search in the admin console.
create index if not exists visitor_red_list_name_idx
  on public.visitor_red_list (lower(full_name));

alter table public.visitor_red_list enable row level security;

-- Admins manage the list. auth_account_type() is the existing SECURITY
-- DEFINER helper that reads the caller's own profiles.account_type (see
-- CLAUDE.md), used here rather than repeating its subquery.
drop policy if exists "Admins manage the red list" on public.visitor_red_list;
create policy "Admins manage the red list"
  on public.visitor_red_list
  for all
  to authenticated
  using (public.auth_account_type() = 'admin')
  with check (public.auth_account_type() = 'admin');

-- Guards read it to check a visitor they are about to approve. Select only —
-- a guard can never add, lift, or edit an entry.
drop policy if exists "Guards read the red list" on public.visitor_red_list;
create policy "Guards read the red list"
  on public.visitor_red_list
  for select
  to authenticated
  using (public.auth_account_type() = 'guard');

-- No policy grants a visitor anything. account_type is 'visitor' for every
-- anonymous registration session, so neither policy above matches and the
-- table is invisible to them — including the fact that they are on it.

comment on table public.visitor_red_list is
  'Visitors barred from entry. Admin-managed, guard-readable, invisible to visitors. Entries are lifted by setting removed_at/removal_reason, never deleted.';


-- --------------------------------------------------------------------------
-- Face-match flag on a registration
-- --------------------------------------------------------------------------
--
-- The ID-number match is enforced at registration time (the submit is
-- rejected). A face match is deliberately NOT an automatic block: AWS
-- Rekognition false positives would deny entry to the wrong person, so the
-- result is recorded on the registration and surfaced to the guard as a
-- warning on the Pending screen, where a human decides.
--
-- Both columns are nullable and default to null, so every existing row is
-- untouched and reads as "no face check was run". approve_visitor /
-- reject_visitor / complete_checkout all select */returning *, so they carry
-- these through with no change — same as the building/accompanying_minors
-- columns added earlier.

alter table public.visitor_registrations
  add column if not exists red_list_face_match_score numeric,
  add column if not exists red_list_face_match_entry_id uuid
    references public.visitor_red_list (id) on delete set null;

comment on column public.visitor_registrations.red_list_face_match_score is
  'Best AWS Rekognition similarity (0-100) against a red-list face photo at registration time, when it crossed the match threshold. Null means no match, or that no face check ran.';

comment on column public.visitor_registrations.red_list_face_match_entry_id is
  'The visitor_red_list entry whose face photo matched. A warning for the guard, never an automatic block.';
