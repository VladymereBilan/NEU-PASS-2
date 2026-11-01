-- AI edge-function rate limiting.
--
-- Closes the cost-abuse vector noted in the 2026-10-23 pre-defense audit:
-- anonymous sign-ins are unlimited and free, so a script could open a session
-- and call extract-id-text / detect-face / check-duplicate-face in a loop,
-- running up an AWS Textract/Rekognition bill. Those functions already require
-- a session, cap image size at 5 MB and verify `{auth.uid()}/` path ownership,
-- but Turnstile only gates the *final* registration submit, not the per-step
-- AI calls.
--
-- Counters live in Postgres rather than in each function's memory because Edge
-- Functions are distributed and short-lived — a per-instance counter would
-- reset constantly and never actually cap anything. Same reasoning as moving
-- the admin login lockout into Postgres (commit 652601d).
--
-- Two dimensions are enforced per call:
--   * subject  — one visitor session (or one guard) hammering a function.
--   * global   — a circuit breaker across all callers, which is the only thing
--                that helps when the attacker just opens a fresh anonymous
--                session per request.

create table if not exists public.ai_rate_limit_counters (
  -- "<function-name>:subject:<uuid>" or "<function-name>:global"
  bucket_key text primary key,
  window_started_at timestamptz not null,
  call_count integer not null
);

comment on table public.ai_rate_limit_counters is
  'Fixed-window call counters for the AWS-backed edge functions. Written only by consume_ai_rate_limit(); no client-facing policies by design.';

-- No policies are defined on purpose: nothing client-facing may read or write
-- these counters. consume_ai_rate_limit() is SECURITY DEFINER and the edge
-- functions reach it with the service_role key, both of which bypass RLS.
alter table public.ai_rate_limit_counters enable row level security;

-- Consumes one unit from the caller's subject bucket and, if that passes, from
-- the function's global bucket. Fixed-window rather than sliding: cheaper, and
-- the goal here is a spend ceiling, not precise fairness.
--
-- Returns allowed=false with the scope that tripped and how long until that
-- window rolls over. The subject bucket is checked first and returns early, so
-- one abusive session cannot burn down the global budget for everyone else.
create or replace function public.consume_ai_rate_limit(
  p_function_name text,
  p_subject_id text,
  p_subject_limit integer,
  p_global_limit integer,
  p_window_seconds integer
)
returns table (allowed boolean, scope text, retry_after_seconds integer)
language plpgsql
security definer
-- Pinned so a mutable search_path can't be used to shadow the objects below
-- (also what Supabase's own linter wants on SECURITY DEFINER functions).
set search_path = public, pg_temp
as $$
declare
  v_window interval := make_interval(secs => greatest(coalesce(p_window_seconds, 3600), 1));
  v_count integer;
  v_started timestamptz;
begin
  -- Role comparisons in this project must be NULL-safe (IS DISTINCT FROM, not
  -- <>) after the 2026-10-23 auth-bypass finding. There is no role check here
  -- at all: EXECUTE is granted to service_role only (see the grants below), so
  -- the only callers are the edge functions themselves.
  if p_function_name is null or p_subject_id is null then
    raise exception 'consume_ai_rate_limit requires a function name and subject id';
  end if;

  insert into public.ai_rate_limit_counters as c (bucket_key, window_started_at, call_count)
  values (p_function_name || ':subject:' || p_subject_id, now(), 1)
  on conflict (bucket_key) do update
    set window_started_at = case
          when c.window_started_at <= now() - v_window then now()
          else c.window_started_at
        end,
        call_count = case
          when c.window_started_at <= now() - v_window then 1
          else c.call_count + 1
        end
  returning c.call_count, c.window_started_at into v_count, v_started;

  if p_subject_limit is not null and v_count > p_subject_limit then
    return query select
      false,
      'subject'::text,
      greatest(ceil(extract(epoch from (v_started + v_window - now())))::integer, 1);
    return;
  end if;

  insert into public.ai_rate_limit_counters as c (bucket_key, window_started_at, call_count)
  values (p_function_name || ':global', now(), 1)
  on conflict (bucket_key) do update
    set window_started_at = case
          when c.window_started_at <= now() - v_window then now()
          else c.window_started_at
        end,
        call_count = case
          when c.window_started_at <= now() - v_window then 1
          else c.call_count + 1
        end
  returning c.call_count, c.window_started_at into v_count, v_started;

  if p_global_limit is not null and v_count > p_global_limit then
    return query select
      false,
      'global'::text,
      greatest(ceil(extract(epoch from (v_started + v_window - now())))::integer, 1);
    return;
  end if;

  return query select true, null::text, 0;
end;
$$;

-- Postgres grants EXECUTE to PUBLIC by default on new functions, and revoking
-- from `anon`/`authenticated` alone does NOT remove that (the 2026-10-23 audit
-- lesson from reject_visitor_with_reason's `=X/postgres` proacl entry).
-- Revoke PUBLIC explicitly, then grant only service_role.
revoke all on function public.consume_ai_rate_limit(text, text, integer, integer, integer) from public;
revoke all on function public.consume_ai_rate_limit(text, text, integer, integer, integer) from anon;
revoke all on function public.consume_ai_rate_limit(text, text, integer, integer, integer) from authenticated;
grant execute on function public.consume_ai_rate_limit(text, text, integer, integer, integer) to service_role;

-- One row accumulates per anonymous session per function, and anonymous
-- sessions are unbounded, so stale buckets need sweeping. Anything whose
-- window opened over a day ago is far past any window length used here.
create or replace function public.purge_stale_ai_rate_limit_counters()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_deleted integer;
begin
  delete from public.ai_rate_limit_counters
  where window_started_at < now() - interval '1 day';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function public.purge_stale_ai_rate_limit_counters() from public;
revoke all on function public.purge_stale_ai_rate_limit_counters() from anon;
revoke all on function public.purge_stale_ai_rate_limit_counters() from authenticated;
grant execute on function public.purge_stale_ai_rate_limit_counters() to service_role;

-- 3:30 PM UTC = 11:30 PM Manila, outside the 7:00 AM-5:59 PM registration
-- window, so the sweep never contends with live traffic.
select cron.schedule(
  'purge-stale-ai-rate-limit-counters',
  '30 15 * * *',
  $cron$select public.purge_stale_ai_rate_limit_counters();$cron$
);
