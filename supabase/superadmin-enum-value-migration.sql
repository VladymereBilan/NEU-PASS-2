-- Superadmin role, step 1 of 2 (2026-12-13).
--
-- This file contains exactly one statement, and that is the point. Postgres
-- cannot USE an enum value in the same transaction that ADDs it, so adding
-- 'superadmin' has to be committed on its own before
-- supabase/superadmin-role-migration.sql -- which promotes the account and
-- rewrites the policies -- can reference it.
--
-- One-way. ALTER TYPE ... ADD VALUE has no removal counterpart: rolling the
-- split back means leaving an unused value in the enum forever. That was
-- weighed in docs/ROLES_AND_PERMISSIONS.md section 5.3 and accepted.
--
-- Additive, so no existing row changes meaning: every current admin stays
-- 'admin' until step 2 promotes the one break-glass account by username.

alter type public.account_type add value if not exists 'superadmin';
