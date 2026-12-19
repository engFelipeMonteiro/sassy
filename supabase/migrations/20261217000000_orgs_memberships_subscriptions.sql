-- =====================================================================
-- Multi-tenant base: organizations, memberships, billing, trial
--
-- * RLS is ENABLED on every table. The browser (publishable key) can only
--   read what the logged-in user is entitled to; billing and trial writes
--   happen server-side with the secret key.
-- * Billing is provider-agnostic: Stripe, Asaas, etc. are identified by
--   `provider` + external ids. No table or column is provider-specific.
-- * Trial: 7 days counted from the org's creation, granted only once per
--   CNPJ (validated server-side against a public registry lookup).
-- =====================================================================

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table public.organizations (
  id             uuid primary key default gen_random_uuid(),
  name           text not null check (char_length(name) between 1 and 120),
  is_personal    boolean not null default false,
  cnpj           text check (cnpj ~ '^[0-9]{14}$'),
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

-- Supported payment providers. Add new ones here (e.g. 'pagarme').
create type public.billing_provider as enum ('stripe', 'asaas');

-- Normalized status. Each provider adapter maps its own statuses to these.
create type public.subscription_status as enum (
  'trialing', 'active', 'past_due', 'canceled', 'incomplete', 'paused'
);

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
  cnpj         text primary key check (cnpj ~ '^[0-9]{14}$'),
  org_id       uuid references public.organizations(id) on delete set null,
  legal_name   text,
  claimed_at   timestamptz not null default now()
);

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

-- Effective plan of an org:
--   1. a paid plan if there is an active/trialing/past_due subscription
--   2. 'trial'   while a CNPJ trial is running (until trial_ends_at)
--   3. 'expired' otherwise (no free-forever fallback)
-- Only members of the org (or the server, which has no auth.uid()) can ask.
create or replace function public.org_plan(p_org_id uuid)
returns text
language plpgsql stable security definer
set search_path = ''
as $$
declare
  v_plan text;
  v_trial_ends timestamptz;
begin
  if auth.uid() is not null and not public.is_org_member(p_org_id) then
    raise exception 'not a member of this organization' using errcode = '42501';
  end if;

  select plan into v_plan
  from public.subscriptions
  where org_id = p_org_id and status in ('active', 'trialing', 'past_due')
  order by created_at desc
  limit 1;

  if v_plan is not null then
    return v_plan;
  end if;

  select trial_ends_at into v_trial_ends from public.organizations where id = p_org_id;
  if v_trial_ends is not null and v_trial_ends > now() then
    return 'trial';
  end if;

  return 'expired';
end;
$$;

revoke all on function public.is_org_member(uuid) from public;
revoke all on function public.has_org_role(uuid, public.org_role[]) from public;
revoke all on function public.org_plan(uuid) from public;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.has_org_role(uuid, public.org_role[]) to authenticated;
grant execute on function public.org_plan(uuid) to authenticated, service_role;

-- ---------------------------------------------------------------------
-- Trial claim (server only). The route validates the CNPJ against a
-- public registry BEFORE calling this; here we enforce the business rules
-- atomically: 7-day window from org creation and one trial per CNPJ.
-- Returns: 'granted' | 'cnpj_already_used' | 'org_already_has_trial'
--        | 'window_expired' | 'org_not_found'
-- ---------------------------------------------------------------------

create or replace function public.claim_trial(p_org_id uuid, p_cnpj text, p_legal_name text)
returns text
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org public.organizations%rowtype;
begin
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

revoke all on function public.claim_trial(uuid, text, text) from public, anon, authenticated;
grant execute on function public.claim_trial(uuid, text, text) to service_role;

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
begin
  insert into public.organizations (name, is_personal, created_by)
  values (coalesce(nullif(new.raw_user_meta_data->>'name', ''), split_part(new.email, '@', 1), 'Personal'),
          true, new.id)
  returning id into v_org_id;

  insert into public.memberships (org_id, user_id, role)
  values (v_org_id, new.id, 'owner');

  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------------------------------------------------------------------
-- Team orgs are created through this RPC (org + owner membership atomically)
-- ---------------------------------------------------------------------

create or replace function public.create_organization(p_name text)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org_id uuid;
begin
  if auth.uid() is null then
    raise exception 'not authenticated';
  end if;

  insert into public.organizations (name, is_personal, created_by)
  values (p_name, false, auth.uid())
  returning id into v_org_id;

  insert into public.memberships (org_id, user_id, role)
  values (v_org_id, auth.uid(), 'owner');

  return v_org_id;
end;
$$;

revoke all on function public.create_organization(text) from public;
grant execute on function public.create_organization(text) to authenticated;

-- ---------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------

alter table public.organizations     enable row level security;
alter table public.memberships       enable row level security;
alter table public.billing_customers enable row level security;  -- no policies: server only
alter table public.subscriptions     enable row level security;
alter table public.billing_events    enable row level security;  -- no policies: server only
alter table public.trial_claims      enable row level security;  -- no policies: server only

-- organizations: members read; owner/admin rename. cnpj / trial_ends_at
-- are written only by the server (claim_trial).
create policy "org members can read org"
  on public.organizations for select to authenticated
  using (public.is_org_member(id));

create policy "org admins can update org"
  on public.organizations for update to authenticated
  using (public.has_org_role(id, array['owner','admin']::public.org_role[]))
  with check (public.has_org_role(id, array['owner','admin']::public.org_role[]));

revoke insert, update on public.organizations from authenticated;
grant update (name) on public.organizations to authenticated;

-- memberships: members see who is in their orgs; owner/admin manage members.
create policy "members can read memberships of their orgs"
  on public.memberships for select to authenticated
  using (public.is_org_member(org_id));

create policy "admins can add members"
  on public.memberships for insert to authenticated
  with check (
    public.has_org_role(org_id, array['owner','admin']::public.org_role[])
    and role <> 'owner'   -- ownership transfer is a server-side operation
  );

create policy "admins can change member roles"
  on public.memberships for update to authenticated
  using (public.has_org_role(org_id, array['owner','admin']::public.org_role[]) and role <> 'owner')
  with check (public.has_org_role(org_id, array['owner','admin']::public.org_role[]) and role <> 'owner');

create policy "admins remove members, anyone can leave"
  on public.memberships for delete to authenticated
  using (
    role <> 'owner'
    and (user_id = auth.uid()
         or public.has_org_role(org_id, array['owner','admin']::public.org_role[]))
  );

-- subscriptions: read-only for members. No insert/update/delete policies,
-- so only the server (webhook) can write.
create policy "members can read org subscriptions"
  on public.subscriptions for select to authenticated
  using (public.is_org_member(org_id));

-- ---------------------------------------------------------------------
-- Template for every business table you add later:
--
--   create table public.projects (
--     id uuid primary key default gen_random_uuid(),
--     org_id uuid not null references public.organizations(id) on delete cascade,
--     ...
--   );
--   alter table public.projects enable row level security;
--   create policy "members crud" on public.projects for all to authenticated
--     using (public.is_org_member(org_id))
--     with check (public.is_org_member(org_id));
-- ---------------------------------------------------------------------
