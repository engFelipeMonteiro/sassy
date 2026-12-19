-- =====================================================================
-- Fixed-window rate limiting in Postgres (no external service needed).
-- Only the server (secret key / service_role) can call it.
-- =====================================================================

create table public.rate_limits (
  key          text        not null,
  window_start timestamptz not null,
  count        integer     not null default 0,
  primary key (key, window_start)
);

alter table public.rate_limits enable row level security;  -- no policies: server only
revoke all on public.rate_limits from public, anon, authenticated;
grant all on public.rate_limits to service_role;

-- Registers one hit for `p_key` and returns true while the caller is within
-- `p_limit` hits per `p_window_seconds`.
create or replace function public.rate_limit_hit(p_key text, p_limit integer, p_window_seconds integer)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_window timestamptz := pg_catalog.to_timestamp(
    pg_catalog.floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds
  );
  v_count  integer;
begin
  insert into public.rate_limits as rl (key, window_start, count)
  values (p_key, v_window, 1)
  on conflict (key, window_start) do update set count = rl.count + 1
  returning count into v_count;

  -- Opportunistic cleanup of old windows (~1% of calls).
  if pg_catalog.random() < 0.01 then
    delete from public.rate_limits where window_start < now() - interval '1 day';
  end if;

  return v_count <= p_limit;
end;
$$;

revoke all on function public.rate_limit_hit(text, integer, integer) from public, anon, authenticated;
grant execute on function public.rate_limit_hit(text, integer, integer) to service_role;
