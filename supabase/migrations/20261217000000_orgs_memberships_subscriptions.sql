-- =====================================================================
-- Multi-tenant base: organizations, memberships, billing, trial
--
-- * RLS is ENABLED on every table with default-deny privileges for anon
--   and minimal column/operation grants for authenticated.
-- * Billing is provider-agnostic: Stripe, Asaas, etc. are identified by
--   `provider` + external ids.
-- * Trial: 7 days counted from the org's creation, granted only once per
--   CNPJ (supports numeric and alphanumeric CNPJ per IN RFB 2.229/2024).
-- =====================================================================

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table public.organizations (
  id             uuid primary key default gen_random_uuid(),
  name           text not null check (pg_catalog.char_length(pg_catalog.btrim(name)) between 1 and 120),
  is_personal    boolean not null default false,
  cnpj           text check (cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$'),
  trial_ends_at  timestamptz,                  -- set only when a CNPJ trial is granted
  created_by     uuid references auth.users(id) on delete set null,
  created_at     timestamptz not null default now()
);

create type public.org_role as enum ('owner', 'admin', 'member');

create table public.memberships (
  org_id     uuid not null references public.organizations(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       public.org_role not null default 'member',
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);

create index memberships_user_id_idx on public.memberships(user_id);

-- Supported payment providers.
create type public.billing_provider as enum ('stripe', 'asaas');

-- Normalized status. Each provider adapter maps its own statuses to these.
create type public.subscription_status as enum (
  'trialing', 'active', 'past_due', 'canceled', 'incomplete', 'paused'
);

-- Singleton configuration shared between _org_effective_plan() and billing jobs.
create table public.billing_settings (
  id                  boolean primary key default true check (id),
  past_due_grace_days integer not null default 7 check (past_due_grace_days between 0 and 60),
  incomplete_ttl_days integer not null default 7 check (incomplete_ttl_days between 1 and 30),
  updated_at          timestamptz not null default now()
);

insert into public.billing_settings (id) values (true) on conflict (id) do nothing;

-- An org's customer record at a given provider (one per provider).
create table public.billing_customers (
  org_id      uuid not null references public.organizations(id) on delete cascade,
  provider    public.billing_provider not null,
  external_id text not null,
  created_at  timestamptz not null default now(),
  primary key (org_id, provider),
  unique (provider, external_id)
);

create table public.subscriptions (
  id                       uuid primary key default gen_random_uuid(),
  org_id                   uuid not null references public.organizations(id) on delete cascade,
  provider                 public.billing_provider not null,
  external_subscription_id text not null,
  external_price_id        text not null,
  plan                     text not null check (plan in ('starter', 'creator', 'pro')),
  status                   public.subscription_status not null,
  current_period_start     timestamptz,
  current_period_end       timestamptz,
  cancel_at_period_end     boolean not null default false,
  past_due_since           timestamptz,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  unique (provider, external_subscription_id)
);

create index subscriptions_org_id_idx on public.subscriptions(org_id);

-- Webhook idempotency: each provider event is processed at most once.
create table public.billing_events (
  provider          public.billing_provider not null,
  external_event_id text not null,
  type              text not null,
  processed_at      timestamptz not null default now(),
  primary key (provider, external_event_id)
);

-- One trial per CNPJ, forever. Survives org deletion on purpose.
create table public.trial_claims (
  cnpj         text primary key check (cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$'),
  org_id       uuid references public.organizations(id) on delete set null,
  legal_name   text,
  claimed_at   timestamptz not null default now()
);

-- Audit log for manual support releases of disputed/griefed trial claims.
create table public.trial_claim_releases (
  id              uuid primary key default gen_random_uuid(),
  cnpj            text not null check (cnpj ~ '^[0-9A-Z]{12}[0-9]{2}$'),
  released_org_id uuid references public.organizations(id) on delete set null,
  reason          text not null check (pg_catalog.char_length(pg_catalog.btrim(reason)) between 3 and 500),
  released_at     timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Triggers for subscription past_due tracking & last-owner invariant
-- ---------------------------------------------------------------------

create or replace function public.sync_subscription_past_due_since()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.status = 'past_due' then
    if tg_op = 'UPDATE' and old.status = 'past_due' then
      if new.past_due_since is null then
        new.past_due_since := coalesce(old.past_due_since, now());
      elsif old.past_due_since is not null and new.past_due_since > old.past_due_since then
        new.past_due_since := old.past_due_since;
      end if;
    else
      new.past_due_since := coalesce(new.past_due_since, now());
    end if;
  else
    new.past_due_since := null;
  end if;
  return new;
end;
$$;

create trigger trg_sync_subscription_past_due_since
  before insert or update on public.subscriptions
  for each row execute function public.sync_subscription_past_due_since();

create or replace function public.enforce_org_has_owner()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if old.role = 'owner' and (tg_op = 'DELETE' or new.role <> 'owner') then
    -- Allow cascade deletion when the parent organization itself is being deleted.
    perform 1 from public.organizations where id = old.org_id for update;
    if found and not exists (
      select 1 from public.memberships
      where org_id = old.org_id and role = 'owner' and user_id <> old.user_id
    ) then
      raise exception 'organization must have at least one owner' using errcode = '23514';
    end if;
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

create trigger trg_enforce_org_has_owner
  before update of role or delete on public.memberships
  for each row execute function public.enforce_org_has_owner();

-- ---------------------------------------------------------------------
-- Helper functions (SECURITY DEFINER avoids RLS recursion on memberships)
-- ---------------------------------------------------------------------

create or replace function public.is_org_member(p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships
    where org_id = p_org_id and user_id = auth.uid()
  );
$$;

create or replace function public.has_org_role(p_org_id uuid, p_roles public.org_role[])
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.memberships
    where org_id = p_org_id and user_id = auth.uid() and role = any(p_roles)
  );
$$;

-- Internal exception-free plan resolver. Never exposed directly to API roles.
create or replace function public._org_effective_plan(p_org_id uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_plan       text;
  v_trial_ends timestamptz;
  v_grace_days integer;
begin
  select bs.past_due_grace_days into v_grace_days
  from public.billing_settings bs
  where bs.id = true;
  v_grace_days := coalesce(v_grace_days, 7);

  select s.plan into v_plan
  from public.subscriptions s
  where s.org_id = p_org_id
    and (
      (s.status in ('active', 'trialing')
        and not (s.cancel_at_period_end
                 and s.current_period_end is not null
                 and s.current_period_end <= now()))
      or (s.status = 'past_due'
        and s.past_due_since is not null
        and s.past_due_since + pg_catalog.make_interval(days => v_grace_days) > now())
    )
  order by (
    case s.plan
      when 'pro'     then 30
      when 'creator' then 20
      when 'starter' then 10
      else 0
    end
  ) desc, s.updated_at desc
  limit 1;

  if v_plan is not null then
    return v_plan;
  end if;

  select o.trial_ends_at into v_trial_ends
  from public.organizations o
  where o.id = p_org_id;

  if v_trial_ends is not null and v_trial_ends > now() then
    return 'trial';
  end if;

  return 'expired';
end;
$$;

-- Effective plan of an org (RPC-exposed; rejects non-members with 42501).
create or replace function public.org_plan(p_org_id uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and not public.is_org_member(p_org_id) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;

  return public._org_effective_plan(p_org_id);
end;
$$;

-- Exception-free entitlement guard for RLS policies. Never raises 42501.
create or replace function public.org_has_access(p_org_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $$
  select public.is_org_member(p_org_id)
     and public._org_effective_plan(p_org_id) <> 'expired';
$$;

revoke all on function public.sync_subscription_past_due_since() from public, anon, authenticated, service_role;
revoke all on function public.enforce_org_has_owner() from public, anon, authenticated, service_role;
revoke all on function public._org_effective_plan(uuid) from public, anon, authenticated, service_role;
revoke all on function public.is_org_member(uuid) from public, anon, authenticated;
revoke all on function public.has_org_role(uuid, public.org_role[]) from public, anon, authenticated;
revoke all on function public.org_plan(uuid) from public, anon, authenticated;
revoke all on function public.org_has_access(uuid) from public, anon, authenticated;

grant execute on function public.is_org_member(uuid) to authenticated, service_role;
grant execute on function public.has_org_role(uuid, public.org_role[]) to authenticated, service_role;
grant execute on function public.org_plan(uuid) to authenticated, service_role;
grant execute on function public.org_has_access(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Trial claim & audited support release (server only)
-- ---------------------------------------------------------------------

create or replace function public.claim_trial(p_org_id uuid, p_cnpj text, p_legal_name text)
returns text
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org public.organizations%rowtype;
begin
  if p_cnpj is null or p_cnpj !~ '^[0-9A-Z]{12}[0-9]{2}$' then
    return 'invalid_cnpj';
  end if;

  select * into v_org from public.organizations where id = p_org_id for update;
  if not found then
    return 'org_not_found';
  end if;

  if v_org.trial_ends_at is not null then
    return 'org_already_has_trial';
  end if;

  if now() >= v_org.created_at + interval '7 days' then
    return 'window_expired';
  end if;

  insert into public.trial_claims (cnpj, org_id, legal_name)
  values (p_cnpj, p_org_id, p_legal_name)
  on conflict (cnpj) do nothing;

  if not found then
    return 'cnpj_already_used';
  end if;

  update public.organizations
  set cnpj = p_cnpj,
      trial_ends_at = v_org.created_at + interval '7 days'
  where id = p_org_id;

  return 'granted';
end;
$$;

create or replace function public.release_trial_claim(p_cnpj text, p_reason text)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_reason text := pg_catalog.btrim(coalesce(p_reason, ''));
begin
  if p_cnpj is null or p_cnpj !~ '^[0-9A-Z]{12}[0-9]{2}$' then
    raise exception 'invalid CNPJ format' using errcode = '22023';
  end if;

  if pg_catalog.char_length(v_reason) < 3 then
    raise exception 'release reason is required' using errcode = '22023';
  end if;

  delete from public.trial_claims
  where cnpj = p_cnpj
  returning org_id into v_org_id;

  if not found then
    return false;
  end if;

  insert into public.trial_claim_releases (cnpj, released_org_id, reason)
  values (p_cnpj, v_org_id, pg_catalog.left(v_reason, 500));

  if v_org_id is not null then
    update public.organizations
    set cnpj = null,
        trial_ends_at = case
          when trial_ends_at > now() then now()
          else trial_ends_at
        end
    where id = v_org_id;
  end if;

  return true;
end;
$$;

revoke all on function public.claim_trial(uuid, text, text) from public, anon, authenticated;
revoke all on function public.release_trial_claim(text, text) from public, anon, authenticated;
grant execute on function public.claim_trial(uuid, text, text) to service_role;
grant execute on function public.release_trial_claim(text, text) to service_role;

-- ---------------------------------------------------------------------
-- Personal org created automatically on signup
-- ---------------------------------------------------------------------

create or replace function public.handle_new_user()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_name   text;
begin
  v_name := coalesce(
    nullif(pg_catalog.btrim(pg_catalog.left(pg_catalog.btrim(coalesce(new.raw_user_meta_data->>'name', '')), 120)), ''),
    nullif(pg_catalog.btrim(pg_catalog.left(pg_catalog.btrim(pg_catalog.split_part(coalesce(new.email, ''), '@', 1)), 120)), ''),
    'Personal'
  );

  insert into public.organizations (name, is_personal, created_by)
  values (v_name, true, new.id)
  returning id into v_org_id;

  insert into public.memberships (org_id, user_id, role)
  values (v_org_id, new.id, 'owner');

  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated, service_role;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------
-- Team org creation (org + owner membership atomically)
-- ---------------------------------------------------------------------

create or replace function public.create_organization(p_name text)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
  v_name   text := pg_catalog.btrim(coalesce(p_name, ''));
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if pg_catalog.char_length(v_name) < 1 or pg_catalog.char_length(v_name) > 120 then
    raise exception 'invalid organization name' using errcode = '22023';
  end if;

  insert into public.organizations (name, is_personal, created_by)
  values (v_name, false, auth.uid())
  returning id into v_org_id;

  insert into public.memberships (org_id, user_id, role)
  values (v_org_id, auth.uid(), 'owner');

  return v_org_id;
end;
$$;

revoke all on function public.create_organization(text) from public, anon, authenticated;
grant execute on function public.create_organization(text) to authenticated;

-- ---------------------------------------------------------------------
-- Row Level Security & Least-Privilege Table Grants
-- ---------------------------------------------------------------------

alter table public.organizations        enable row level security;
alter table public.memberships          enable row level security;
alter table public.billing_settings     enable row level security; -- no policies: server only
alter table public.billing_customers    enable row level security; -- no policies: server only
alter table public.subscriptions        enable row level security;
alter table public.billing_events       enable row level security; -- no policies: server only
alter table public.trial_claims         enable row level security; -- no policies: server only
alter table public.trial_claim_releases enable row level security; -- no policies: server only

revoke all on public.organizations        from public, anon, authenticated;
revoke all on public.memberships          from public, anon, authenticated;
revoke all on public.billing_settings     from public, anon, authenticated;
revoke all on public.billing_customers    from public, anon, authenticated;
revoke all on public.subscriptions        from public, anon, authenticated;
revoke all on public.billing_events       from public, anon, authenticated;
revoke all on public.trial_claims         from public, anon, authenticated;
revoke all on public.trial_claim_releases from public, anon, authenticated;

grant all on public.organizations        to service_role;
grant all on public.memberships          to service_role;
grant all on public.billing_settings     to service_role;
grant all on public.billing_customers    to service_role;
grant all on public.subscriptions        to service_role;
grant all on public.billing_events       to service_role;
grant all on public.trial_claims         to service_role;
grant all on public.trial_claim_releases to service_role;

-- organizations: members read; owner/admin rename. cnpj / trial_ends_at
-- are written only by the server (claim_trial / release_trial_claim).
grant select, update (name) on public.organizations to authenticated;

create policy "org members can read org"
  on public.organizations for select to authenticated
  using (public.is_org_member(id));

create policy "org admins can update org"
  on public.organizations for update to authenticated
  using (public.has_org_role(id, array['owner','admin']::public.org_role[]))
  with check (public.has_org_role(id, array['owner','admin']::public.org_role[]));

-- memberships: members read; direct INSERT disabled (invites arrive in Phase 5);
-- column-restricted UPDATE (role only), strict role hierarchy, no self-update.
grant select, update (role), delete on public.memberships to authenticated;

create policy "members can read memberships of their orgs"
  on public.memberships for select to authenticated
  using (public.is_org_member(org_id));

create policy "hierarchic role updates only"
  on public.memberships for update to authenticated
  using (
    user_id <> auth.uid()
    and role <> 'owner'
    and (
      public.has_org_role(org_id, array['owner']::public.org_role[])
      or (public.has_org_role(org_id, array['admin']::public.org_role[]) and role = 'member')
    )
  )
  with check (
    user_id <> auth.uid()
    and role <> 'owner'
    and (
      public.has_org_role(org_id, array['owner']::public.org_role[])
      or (public.has_org_role(org_id, array['admin']::public.org_role[]) and role = 'member')
    )
  );

create policy "hierarchic member removal or self leave"
  on public.memberships for delete to authenticated
  using (
    role <> 'owner'
    and (
      user_id = auth.uid()
      or public.has_org_role(org_id, array['owner']::public.org_role[])
      or (public.has_org_role(org_id, array['admin']::public.org_role[]) and role = 'member')
    )
  );

-- subscriptions: read-only for members. Only service_role (webhook/checkout) writes.
grant select on public.subscriptions to authenticated;

create policy "members can read org subscriptions"
  on public.subscriptions for select to authenticated
  using (public.is_org_member(org_id));

-- ---------------------------------------------------------------------
-- Template for every business table you add later (4 separate policies):
--
--   create table public.projects (
--     id uuid primary key default gen_random_uuid(),
--     org_id uuid not null references public.organizations(id) on delete cascade,
--     ...
--   );
--   alter table public.projects enable row level security;
--   revoke all on public.projects from public, anon, authenticated;
--   grant select, insert, update, delete on public.projects to authenticated;
--   grant all on public.projects to service_role;
--
--   create policy "members read projects" on public.projects
--     for select to authenticated
--     using (public.is_org_member(org_id));
--   create policy "active orgs create projects" on public.projects
--     for insert to authenticated
--     with check (public.org_has_access(org_id));
--   create policy "active orgs update projects" on public.projects
--     for update to authenticated
--     using (public.org_has_access(org_id))
--     with check (public.org_has_access(org_id));
--   create policy "active orgs delete projects" on public.projects
--     for delete to authenticated
--     using (public.org_has_access(org_id));
-- ---------------------------------------------------------------------
