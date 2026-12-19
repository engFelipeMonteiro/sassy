-- =====================================================================
-- Phase 5: Multi-org lifecycle — create_organization SQL rate guard,
--          org_invitations with consent-based acceptance, and atomic
--          ownership transfer (`DOM-ORG-02`)
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Harden create_organization() with internal rate limit & quota
-- ---------------------------------------------------------------------

create or replace function public.create_organization(p_name text)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_org_id       uuid;
  v_name         text := pg_catalog.btrim(coalesce(p_name, ''));
  v_allowed      boolean;
  v_created_cnt  integer;
begin
  if auth.uid() is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if pg_catalog.char_length(v_name) < 1 or pg_catalog.char_length(v_name) > 120 then
    raise exception 'invalid organization name' using errcode = '22023';
  end if;

  v_allowed := public.rate_limit_hit('org-create:sql:' || auth.uid()::text, 5, 3600);
  if not coalesce(v_allowed, false) then
    raise exception 'organization creation rate limit exceeded' using errcode = 'P0001';
  end if;

  select count(*)::integer into v_created_cnt
  from public.organizations o
  where o.created_by = auth.uid()
    and o.is_personal = false;

  if v_created_cnt >= 20 then
    raise exception 'organization creation quota exceeded' using errcode = '54000';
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
-- 2. Consent-based organization invitations (org_invitations)
-- ---------------------------------------------------------------------

create table public.org_invitations (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id) on delete cascade,
  email       text not null check (pg_catalog.char_length(pg_catalog.btrim(email)) between 3 and 320),
  role        public.org_role not null check (role in ('admin', 'member')),
  token_hash  text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  invited_by  uuid references auth.users(id) on delete set null,
  expires_at  timestamptz not null default (now() + interval '7 days'),
  accepted_at timestamptz,
  revoked_at  timestamptz,
  created_at  timestamptz not null default now()
);

create unique index org_invitations_active_email_idx
  on public.org_invitations (org_id, pg_catalog.lower(pg_catalog.btrim(email)))
  where accepted_at is null and revoked_at is null;

create index org_invitations_org_id_idx
  on public.org_invitations (org_id, created_at desc);

alter table public.org_invitations enable row level security;

revoke all on public.org_invitations from public, anon, authenticated;
grant all on public.org_invitations to service_role;
grant select, insert, delete on public.org_invitations to authenticated;

create policy "org admins read invitations"
  on public.org_invitations for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'admin']::public.org_role[]));

create policy "hierarchic invitation creation"
  on public.org_invitations for insert to authenticated
  with check (
    (invited_by is null or invited_by = auth.uid())
    and (
      (public.has_org_role(org_id, array['owner']::public.org_role[]) and role in ('admin', 'member'))
      or (public.has_org_role(org_id, array['admin']::public.org_role[]) and role = 'member')
    )
  );

create policy "hierarchic invitation revocation"
  on public.org_invitations for delete to authenticated
  using (
    public.has_org_role(org_id, array['owner']::public.org_role[])
    or (public.has_org_role(org_id, array['admin']::public.org_role[]) and role = 'member')
  );

-- ---------------------------------------------------------------------
-- 3. accept_org_invitation(p_token) — requires verified matching email
-- ---------------------------------------------------------------------

create or replace function public.accept_org_invitation(p_token text)
returns uuid
language plpgsql security definer
set search_path = ''
as $$
declare
  v_user_id     uuid := auth.uid();
  v_user_email  text;
  v_confirmed   timestamptz;
  v_clean_token text := pg_catalog.btrim(coalesce(p_token, ''));
  v_token_hash  text;
  v_inv         public.org_invitations%rowtype;
begin
  if v_user_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select u.email, u.email_confirmed_at
    into v_user_email, v_confirmed
  from auth.users u
  where u.id = v_user_id;

  if v_user_email is null or v_confirmed is null then
    raise exception 'verified email required to accept invitation' using errcode = '42501';
  end if;

  if v_clean_token = '' then
    raise exception 'invitation token is required' using errcode = '22023';
  end if;

  v_token_hash := pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(v_clean_token, 'UTF8')),
    'hex'
  );

  select * into v_inv
  from public.org_invitations i
  where i.token_hash = v_token_hash
  for update;

  if not found then
    raise exception 'invitation not found' using errcode = 'P0002';
  end if;

  if v_inv.revoked_at is not null then
    raise exception 'invitation has been revoked' using errcode = '22023';
  end if;

  if v_inv.accepted_at is not null then
    raise exception 'invitation has already been accepted' using errcode = '22023';
  end if;

  if v_inv.expires_at <= now() then
    raise exception 'invitation has expired' using errcode = '22023';
  end if;

  if pg_catalog.lower(pg_catalog.btrim(v_inv.email)) <> pg_catalog.lower(pg_catalog.btrim(v_user_email)) then
    raise exception 'invitation email does not match authenticated user' using errcode = '42501';
  end if;

  insert into public.memberships (org_id, user_id, role)
  values (v_inv.org_id, v_user_id, v_inv.role)
  on conflict (org_id, user_id) do nothing;

  update public.org_invitations i
  set accepted_at = now()
  where i.id = v_inv.id;

  return v_inv.org_id;
end;
$$;

revoke all on function public.accept_org_invitation(text) from public, anon, authenticated;
grant execute on function public.accept_org_invitation(text) to authenticated;

-- ---------------------------------------------------------------------
-- 4. transfer_org_ownership(p_org_id, p_new_owner_id) — atomic swap
-- ---------------------------------------------------------------------

create or replace function public.transfer_org_ownership(
  p_org_id       uuid,
  p_new_owner_id uuid
)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_caller_id uuid := auth.uid();
begin
  if v_caller_id is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  if p_new_owner_id is null or p_new_owner_id = v_caller_id then
    raise exception 'new owner must be a different organization member' using errcode = '22023';
  end if;

  perform 1
  from public.organizations o
  where o.id = p_org_id
  for update;

  if not found then
    raise exception 'organization not found' using errcode = 'P0002';
  end if;

  if not public.has_org_role(p_org_id, array['owner']::public.org_role[]) then
    raise exception 'only an owner can transfer ownership' using errcode = '42501';
  end if;

  perform 1
  from public.memberships m
  where m.org_id = p_org_id
    and m.user_id = p_new_owner_id
  for update;

  if not found then
    raise exception 'target user is not a member of this organization' using errcode = 'P0002';
  end if;

  -- Promote BEFORE demoting so trg_enforce_org_has_owner is always satisfied.
  update public.memberships m
  set role = 'owner'
  where m.org_id = p_org_id
    and m.user_id = p_new_owner_id;

  update public.memberships m
  set role = 'admin'
  where m.org_id = p_org_id
    and m.user_id = v_caller_id;
end;
$$;

revoke all on function public.transfer_org_ownership(uuid, uuid) from public, anon, authenticated;
grant execute on function public.transfer_org_ownership(uuid, uuid) to authenticated;
