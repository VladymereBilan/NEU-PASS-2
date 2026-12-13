-- ============================================================================
-- BACKUP — public.log_visitor_registration_change()
-- ============================================================================
-- Captured from the LIVE production project (bhqxgfjpqavbaeuwqxgw) on
-- 2026-12-13, via:
--     select pg_get_functiondef('public.log_visitor_registration_change'::regproc);
--
-- This is the verbatim pre-enrichment source, saved BEFORE the item 6 trigger
-- enrichment replaced it. To roll the enrichment back, run this file as-is
-- (it is a CREATE OR REPLACE) and then restore the trigger definition below.
--
-- NOTE the trigger is AFTER UPDATE ONLY -- see the recorded definition at the
-- bottom of this file. The initial registration INSERT was therefore never
-- audited before the enrichment; the function body dereferences `old`
-- unguarded, so it could not have survived an INSERT firing anyway.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.log_visitor_registration_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_actor_label text;
  v_action text;
begin
  select coalesce(nullif(username, ''), nullif(email, ''), 'system')
  into v_actor_label
  from profiles where id = auth.uid();

  v_actor_label := coalesce(v_actor_label, 'system');

  if old.registration_status is distinct from new.registration_status then
    v_action := 'Visitor registration ' || lower(new.registration_status::text);
    insert into audit_logs (action, actor_id, actor_label, target_type, target_id)
    values (v_action, auth.uid(), v_actor_label, 'visitor_registration', new.id);
  end if;

  if old.checkout_status is distinct from new.checkout_status then
    v_action := 'Checkout ' || lower(new.checkout_status::text);
    insert into audit_logs (action, actor_id, actor_label, target_type, target_id)
    values (v_action, auth.uid(), v_actor_label, 'visitor_registration', new.id);
  end if;

  return new;
end;
$function$;

-- ----------------------------------------------------------------------------
-- Trigger definition as it stood at backup time (pg_get_triggerdef):
--
--   CREATE TRIGGER trg_log_visitor_registration_change
--     AFTER UPDATE ON public.visitor_registrations
--     FOR EACH ROW EXECUTE FUNCTION log_visitor_registration_change();
--
-- To fully revert the enrichment, also run:
--   drop trigger if exists trg_log_visitor_registration_change on public.visitor_registrations;
--   create trigger trg_log_visitor_registration_change
--     after update on public.visitor_registrations
--     for each row execute function public.log_visitor_registration_change();
-- ----------------------------------------------------------------------------
