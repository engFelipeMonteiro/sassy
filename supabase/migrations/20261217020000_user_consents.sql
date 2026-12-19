-- =====================================================================
-- Server-side LGPD terms & privacy consent tracking.
-- Users can read their own consent rows; writes happen strictly on the
-- server via the service_role client.
-- =====================================================================

create table public.user_consents (
  user_id       uuid        not null references auth.users(id) on delete cascade,
  terms_version text        not null check (pg_catalog.char_length(pg_catalog.btrim(terms_version)) between 1 and 64),
  accepted_at   timestamptz not null default now(),
  ip_hash       text,
  user_agent    text,
  primary key (user_id, terms_version)
);

alter table public.user_consents enable row level security;

revoke all on public.user_consents from public, anon, authenticated;
grant all on public.user_consents to service_role;
grant select on public.user_consents to authenticated;

create policy "users read own consents"
  on public.user_consents for select to authenticated
  using (user_id = auth.uid());
