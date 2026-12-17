-- =====================================================================
-- Multi-tenant base: organizations, memberships, subscriptions
-- RLS is ENABLED on every table. The browser (publishable key) can only
-- read what the logged-in user is entitled to; all billing writes happen
-- server-side with the secret key (webhook / checkout).
-- =====================================================================

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------

create table public.organizations (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null check (char_length(name) between 1 and 120),
  is_personal        boolean not null default false,
  stripe_customer_id text unique,
  created_by         uuid references auth.users(id) on delete set null,
  created_at         timestamptz not null default now()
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

create table public.subscriptions (
  id                     uuid primary key default gen_random_uuid(),
  org_id                 uuid not null references public.organizations(id) on delete cascade,
  stripe_subscription_id text not null unique,
  stripe_price_id        text not null,
  plan                   text not null check (plan in ('starter', 'creator', 'pro')),
  status                 text not null check (status in (
                           'active', 'trialing', 'past_due', 'canceled',
                           'incomplete', 'incomplete_expired', 'unpaid', 'paused')),
  current_period_start   timestamptz,
  current_period_end     timestamptz,
  cancel_at_period_end   boolean not null default false,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create index subscriptions_org_id_idx on public.subscriptions(org_id);

-- Webhook idempotency: each Stripe event is processed at most once.
create table public.stripe_events (
  id           text primary key,          -- Stripe event.id
  type         text not null,
  processed_at timestamptz not null default now()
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

-- Effective plan of an org: latest subscription that grants access, else 'free'.
create or replace function public.org_plan(p_org_id uuid)
returns text
language sql stable security definer
set search_path = ''
as $$
  select coalesce((
    select plan from public.subscriptions
    where org_id = p_org_id and status in ('active', 'trialing')
    order by created_at desc
    limit 1
  ), 'free');
$$;

revoke all on function public.is_org_member(uuid) from public;
revoke all on function public.has_org_role(uuid, public.org_role[]) from public;
revoke all on function public.org_plan(uuid) from public;
grant execute on function public.is_org_member(uuid) to authenticated;
grant execute on function public.has_org_role(uuid, public.org_role[]) to authenticated;
grant execute on function public.org_plan(uuid) to authenticated;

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
-- Row Level Security
-- ---------------------------------------------------------------------

alter table public.organizations enable row level security;
alter table public.memberships   enable row level security;
alter table public.subscriptions enable row level security;
alter table public.stripe_events enable row level security;  -- no policies: server only

-- organizations: members read; owner/admin rename. Billing fields are
-- written only by the server (secret key bypasses RLS).
create policy "org members can read org"
  on public.organizations for select to authenticated
  using (public.is_org_member(id));

create policy "org admins can update org"
  on public.organizations for update to authenticated
  using (public.has_org_role(id, array['owner','admin']::public.org_role[]))
  with check (public.has_org_role(id, array['owner','admin']::public.org_role[]));

-- Block clients from touching stripe_customer_id / is_personal via column grants.
revoke update on public.organizations from authenticated;
grant update (name) on public.organizations to authenticated;

-- Clients never insert orgs directly: they call create_organization(),
-- which creates the org and the owner membership atomically.
revoke insert on public.organizations from authenticated;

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
