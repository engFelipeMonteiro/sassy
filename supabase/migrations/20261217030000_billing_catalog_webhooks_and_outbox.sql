-- =====================================================================
-- Phase 3: Billing catalog, checkout_attempts lock, atomic webhook
--          claim state machine, domain_outbox, and snapshot RPC
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. Versionable Billing Catalog (BIL-CAT-01)
-- ---------------------------------------------------------------------

create table public.plans (
  id         text primary key check (pg_catalog.char_length(pg_catalog.btrim(id)) between 1 and 64),
  name       text not null check (pg_catalog.char_length(pg_catalog.btrim(name)) between 1 and 120),
  tier_rank  integer not null unique,
  active     boolean not null default true,
  sort_order integer not null default 0
);

create table public.plan_prices (
  id                uuid primary key default gen_random_uuid(),
  plan_id           text not null references public.plans(id) on delete restrict,
  provider          public.billing_provider not null,
  interval          text not null check (interval in ('month', 'year')),
  currency          char(3) not null check (currency ~ '^[a-z]{3}$'),
  amount_minor      bigint not null check (amount_minor > 0),
  external_price_id text,
  active            boolean not null default true,
  created_at        timestamptz not null default now(),
  unique (provider, external_price_id)
);

-- Allows deactivating old prices (grandfathered subscriptions) while ensuring
-- at most one active price per (plan, provider, interval, currency).
create unique index plan_prices_active_unique_idx
  on public.plan_prices (plan_id, provider, interval, currency)
  where active = true;

create table public.plan_entitlements (
  plan_id     text not null references public.plans(id) on delete cascade,
  feature_key text not null check (pg_catalog.char_length(pg_catalog.btrim(feature_key)) between 1 and 120),
  limit_value integer,
  primary key (plan_id, feature_key)
);

insert into public.plans (id, name, tier_rank, active, sort_order) values
  ('starter', 'Starter', 10, true, 1),
  ('creator', 'Creator', 20, true, 2),
  ('pro',     'Pro',     30, true, 3)
on conflict (id) do nothing;

-- Baseline Asaas BRL catalog (Stripe prices with real price_* IDs are seeded per environment
-- and validated via `pnpm catalog:verify`).
insert into public.plan_prices (plan_id, provider, interval, currency, amount_minor, external_price_id, active) values
  ('starter', 'asaas', 'month', 'brl',  2900, null, true),
  ('starter', 'asaas', 'year',  'brl', 29000, null, true),
  ('creator', 'asaas', 'month', 'brl',  7900, null, true),
  ('creator', 'asaas', 'year',  'brl', 79000, null, true),
  ('pro',     'asaas', 'month', 'brl', 19900, null, true),
  ('pro',     'asaas', 'year',  'brl', 199000, null, true)
on conflict do nothing;

insert into public.plan_entitlements (plan_id, feature_key, limit_value) values
  ('starter', 'core_features',    null),
  ('starter', 'max_projects',     1),
  ('creator', 'core_features',    null),
  ('creator', 'max_projects',     3),
  ('creator', 'email_support',    null),
  ('pro',     'core_features',    null),
  ('pro',     'max_projects',     null),
  ('pro',     'email_support',    null),
  ('pro',     'priority_support', null)
on conflict (plan_id, feature_key) do nothing;

alter table public.plans             enable row level security;
alter table public.plan_prices       enable row level security;
alter table public.plan_entitlements enable row level security;

revoke all on public.plans             from public, anon, authenticated;
revoke all on public.plan_prices       from public, anon, authenticated;
revoke all on public.plan_entitlements from public, anon, authenticated;

grant all on public.plans             to service_role;
grant all on public.plan_prices       to service_role;
grant all on public.plan_entitlements to service_role;

grant select on public.plans             to anon, authenticated;
grant select on public.plan_prices       to anon, authenticated;
grant select on public.plan_entitlements to anon, authenticated;

create policy "catalog plans are publicly readable when active"
  on public.plans for select to anon, authenticated
  using (active = true);

create policy "catalog prices are publicly readable when active"
  on public.plan_prices for select to anon, authenticated
  using (active = true);

create policy "catalog entitlements are publicly readable"
  on public.plan_entitlements for select to anon, authenticated
  using (true);

-- ---------------------------------------------------------------------
-- 2. Subscriptions Evolution & Dynamic tier_rank Resolver
-- ---------------------------------------------------------------------

alter table public.subscriptions
  drop constraint if exists subscriptions_plan_check;

alter table public.subscriptions
  alter column external_price_id drop not null,
  add column plan_price_id uuid references public.plan_prices(id) on delete set null,
  add column pending_invoice_url text,
  add column inactivation_reason text check (inactivation_reason in ('dunning', 'user_cancel')),
  add constraint subscriptions_plan_fkey foreign key (plan) references public.plans(id) on delete restrict;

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
  left join public.plans p on p.id = s.plan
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
  order by coalesce(p.tier_rank, 0) desc, s.updated_at desc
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

revoke all on function public._org_effective_plan(uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------
-- 3. Checkout Concurrency Lock via checkout_attempts (BIL-GW-02.1)
-- ---------------------------------------------------------------------

create table public.checkout_attempts (
  id            uuid primary key default gen_random_uuid(),
  org_id        uuid not null references public.organizations(id) on delete cascade,
  provider      public.billing_provider not null,
  plan_price_id uuid not null references public.plan_prices(id),
  status        text not null check (status in ('pending', 'completed', 'abandoned', 'failed')),
  external_ref  text,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null default (now() + interval '2 minutes')
);

create unique index checkout_attempts_one_pending_per_org_idx
  on public.checkout_attempts (org_id)
  where status = 'pending';

create index checkout_attempts_org_created_idx
  on public.checkout_attempts (org_id, provider, created_at desc);

alter table public.checkout_attempts enable row level security; -- no policies: server only
revoke all on public.checkout_attempts from public, anon, authenticated;
grant all on public.checkout_attempts to service_role;

create or replace function public.begin_checkout_attempt(
  p_org_id        uuid,
  p_provider      public.billing_provider,
  p_plan_price_id uuid
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  v_grace_days   integer;
  v_has_sub      boolean;
  v_attempt_id   uuid;
  v_prev_ref     text;
  v_price_valid  boolean;
begin
  perform 1
  from public.organizations o
  where o.id = p_org_id
  for update;

  if not found then
    raise exception 'organization not found' using errcode = 'P0002';
  end if;

  select exists (
    select 1
    from public.plan_prices pp
    join public.plans pl on pl.id = pp.plan_id
    where pp.id = p_plan_price_id
      and pp.provider = p_provider
      and pp.active = true
      and pl.active = true
  ) into v_price_valid;

  if not v_price_valid then
    raise exception 'invalid or inactive plan price for provider' using errcode = '22023';
  end if;

  select bs.past_due_grace_days into v_grace_days
  from public.billing_settings bs
  where bs.id = true;
  v_grace_days := coalesce(v_grace_days, 7);

  -- Exact same active-subscription predicate as _org_effective_plan()
  select exists (
    select 1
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
  ) into v_has_sub;

  if v_has_sub then
    return jsonb_build_object(
      'status', 'already_subscribed',
      'attempt_id', null,
      'previous_external_ref', null
    );
  end if;

  update public.checkout_attempts ca
  set status = 'abandoned'
  where ca.org_id = p_org_id
    and ca.status = 'pending'
    and ca.expires_at <= now();

  select ca.external_ref into v_prev_ref
  from public.checkout_attempts ca
  where ca.org_id = p_org_id
    and ca.provider = p_provider
    and ca.status = 'completed'
    and ca.external_ref is not null
  order by ca.created_at desc
  limit 1;

  insert into public.checkout_attempts (org_id, provider, plan_price_id, status, expires_at)
  values (p_org_id, p_provider, p_plan_price_id, 'pending', now() + interval '2 minutes')
  on conflict (org_id) where status = 'pending' do nothing
  returning id into v_attempt_id;

  if v_attempt_id is null then
    return jsonb_build_object(
      'status', 'checkout_in_progress',
      'attempt_id', null,
      'previous_external_ref', null
    );
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'attempt_id', v_attempt_id,
    'previous_external_ref', v_prev_ref
  );
end;
$$;

create or replace function public.complete_checkout_attempt(
  p_attempt_id   uuid,
  p_external_ref text
)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  update public.checkout_attempts ca
  set status       = 'completed',
      external_ref = coalesce(nullif(pg_catalog.btrim(p_external_ref), ''), ca.external_ref)
  where ca.id = p_attempt_id
    and ca.status = 'pending';
end;
$$;

create or replace function public.fail_checkout_attempt(p_attempt_id uuid)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  update public.checkout_attempts ca
  set status = 'failed'
  where ca.id = p_attempt_id
    and ca.status = 'pending';
end;
$$;

create or replace function public.expire_stale_checkout_attempts()
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.checkout_attempts ca
  set status = 'abandoned'
  where ca.status = 'pending'
    and ca.expires_at <= now();

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.register_pending_subscription(
  p_org_id                   uuid,
  p_provider                 public.billing_provider,
  p_external_subscription_id text,
  p_plan                     text,
  p_plan_price_id            uuid,
  p_external_price_id        text,
  p_pending_invoice_url      text
)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.subscriptions (
    org_id,
    provider,
    external_subscription_id,
    external_price_id,
    plan_price_id,
    plan,
    status,
    cancel_at_period_end,
    pending_invoice_url
  )
  values (
    p_org_id,
    p_provider,
    p_external_subscription_id,
    p_external_price_id,
    p_plan_price_id,
    p_plan,
    'incomplete',
    false,
    p_pending_invoice_url
  )
  on conflict (provider, external_subscription_id) do nothing
  returning id into v_id;

  return v_id is not null;
end;
$$;

-- ---------------------------------------------------------------------
-- 4. Webhook Claim State Machine & Transactional Domain Outbox
-- ---------------------------------------------------------------------

alter table public.billing_events
  alter column processed_at drop not null,
  alter column processed_at drop default,
  add column payload       jsonb not null default '{}'::jsonb,
  add column status        text not null default 'processed' check (status in ('processing', 'processed', 'failed')),
  add column attempts      integer not null default 1 check (attempts >= 1),
  add column last_error    text,
  add column locked_at     timestamptz not null default now(),
  add column next_retry_at timestamptz,
  add column created_at    timestamptz not null default now();

create index billing_events_retry_idx
  on public.billing_events (status, next_retry_at, locked_at)
  where status in ('failed', 'processing');

create table public.domain_outbox (
  id              uuid primary key default gen_random_uuid(),
  event_type      text not null check (pg_catalog.char_length(pg_catalog.btrim(event_type)) between 1 and 120),
  dedupe_key      text not null unique,
  payload         jsonb not null default '{}'::jsonb,
  status          text not null default 'pending' check (status in ('pending', 'processing', 'sent', 'failed')),
  attempts        integer not null default 0 check (attempts >= 0),
  last_error      text,
  next_attempt_at timestamptz not null default now(),
  locked_at       timestamptz,
  processed_at    timestamptz,
  created_at      timestamptz not null default now()
);

create index domain_outbox_dispatch_idx
  on public.domain_outbox (status, next_attempt_at, locked_at)
  where status in ('pending', 'failed', 'processing');

alter table public.domain_outbox enable row level security; -- no policies: server only
revoke all on public.domain_outbox from public, anon, authenticated;
grant all on public.domain_outbox to service_role;

create or replace function public.claim_billing_event(
  p_provider public.billing_provider,
  p_event_id text,
  p_type     text,
  p_payload  jsonb
)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_attempts integer;
begin
  insert into public.billing_events as e
    (provider, external_event_id, type, payload, status, attempts, locked_at, next_retry_at, processed_at)
  values
    (p_provider, p_event_id, p_type, coalesce(p_payload, '{}'::jsonb), 'processing', 1, now(), null, null)
  on conflict (provider, external_event_id) do update
    set status        = 'processing',
        attempts      = e.attempts + 1,
        locked_at     = now(),
        last_error    = null,
        next_retry_at = null
    where e.status = 'failed'
       or (e.status = 'processing' and e.locked_at < now() - interval '5 minutes')
  returning e.attempts into v_attempts;

  return v_attempts;
end;
$$;

create or replace function public.complete_billing_event(
  p_provider public.billing_provider,
  p_event_id text
)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  update public.billing_events e
  set status        = 'processed',
      processed_at  = now(),
      last_error    = null,
      next_retry_at = null
  where e.provider = p_provider
    and e.external_event_id = p_event_id;
end;
$$;

create or replace function public.fail_billing_event(
  p_provider            public.billing_provider,
  p_event_id            text,
  p_error               text,
  p_retry_delay_seconds integer default 60
)
returns void
language plpgsql security definer
set search_path = ''
as $$
begin
  update public.billing_events e
  set status        = 'failed',
      last_error    = pg_catalog.left(coalesce(p_error, 'unknown error'), 1000),
      next_retry_at = case
        when p_retry_delay_seconds is null then null
        else now() + pg_catalog.make_interval(secs => greatest(p_retry_delay_seconds, 1))
      end
  where e.provider = p_provider
    and e.external_event_id = p_event_id;
end;
$$;

create or replace function public.claim_retryable_billing_events(
  p_limit        integer default 25,
  p_max_attempts integer default 10
)
returns setof public.billing_events
language plpgsql security definer
set search_path = ''
as $$
begin
  return query
  with candidates as (
    select be.provider, be.external_event_id
    from public.billing_events be
    where (
      be.status = 'failed'
      and be.next_retry_at is not null
      and be.next_retry_at <= now()
      and be.attempts < p_max_attempts
    ) or (
      be.status = 'processing'
      and be.locked_at < now() - interval '5 minutes'
      and be.attempts < p_max_attempts
    )
    order by coalesce(be.next_retry_at, be.locked_at) asc
    limit greatest(coalesce(p_limit, 25), 1)
    for update skip locked
  )
  update public.billing_events be
  set status        = 'processing',
      attempts      = be.attempts + 1,
      locked_at     = now(),
      last_error    = null,
      next_retry_at = null
  from candidates c
  where be.provider = c.provider
    and be.external_event_id = c.external_event_id
  returning be.*;
end;
$$;

create or replace function public.claim_outbox_batch(
  p_limit        integer default 25,
  p_max_attempts integer default 10
)
returns setof public.domain_outbox
language plpgsql security definer
set search_path = ''
as $$
begin
  return query
  with candidates as (
    select o.id
    from public.domain_outbox o
    where (
      o.status in ('pending', 'failed')
      and o.next_attempt_at <= now()
      and o.attempts < p_max_attempts
    ) or (
      o.status = 'processing'
      and o.locked_at < now() - interval '5 minutes'
      and o.attempts < p_max_attempts
    )
    order by coalesce(o.next_attempt_at, o.created_at) asc
    limit greatest(coalesce(p_limit, 25), 1)
    for update skip locked
  )
  update public.domain_outbox o
  set status     = 'processing',
      attempts   = o.attempts + 1,
      locked_at  = now(),
      last_error = null
  from candidates c
  where o.id = c.id
  returning o.*;
end;
$$;

create or replace function public.apply_subscription_snapshot(
  p_org_id   uuid,
  p_provider public.billing_provider,
  p_snapshot jsonb,
  p_outbox   jsonb default '[]'::jsonb
)
returns void
language plpgsql security definer
set search_path = ''
as $$
declare
  v_external_id          text := nullif(pg_catalog.btrim(p_snapshot->>'external_id'), '');
  v_external_price_id    text := nullif(pg_catalog.btrim(p_snapshot->>'external_price_id'), '');
  v_plan_price_id        uuid := nullif(pg_catalog.btrim(p_snapshot->>'plan_price_id'), '')::uuid;
  v_plan                 text := nullif(pg_catalog.btrim(p_snapshot->>'plan'), '');
  v_status               public.subscription_status := (p_snapshot->>'status')::public.subscription_status;
  v_period_start         timestamptz := nullif(pg_catalog.btrim(p_snapshot->>'current_period_start'), '')::timestamptz;
  v_period_end           timestamptz := nullif(pg_catalog.btrim(p_snapshot->>'current_period_end'), '')::timestamptz;
  v_cancel_at_period_end boolean := coalesce((p_snapshot->>'cancel_at_period_end')::boolean, false);
  v_pending_invoice_url  text := nullif(pg_catalog.btrim(p_snapshot->>'pending_invoice_url'), '');
  v_has_inactivation     boolean := p_snapshot ? 'inactivation_reason';
  v_inactivation_reason  text := nullif(pg_catalog.btrim(p_snapshot->>'inactivation_reason'), '');
  v_existing_org_id      uuid;
  v_grace_days           integer;
  v_other_active_id      text;
  v_snapshot_eligible    boolean;
  v_item                 jsonb;
begin
  if v_external_id is null or v_plan is null or v_status is null then
    raise exception 'snapshot missing external_id, plan or status' using errcode = '22023';
  end if;

  perform 1
  from public.organizations o
  where o.id = p_org_id
  for update;

  if not found then
    raise exception 'organization not found' using errcode = 'P0002';
  end if;

  select s.org_id into v_existing_org_id
  from public.subscriptions s
  where s.provider = p_provider
    and s.external_subscription_id = v_external_id;

  if found and v_existing_org_id <> p_org_id then
    raise exception 'SUBSCRIPTION_ORG_MISMATCH' using errcode = '23514';
  end if;

  select bs.past_due_grace_days into v_grace_days
  from public.billing_settings bs
  where bs.id = true;
  v_grace_days := coalesce(v_grace_days, 7);

  v_snapshot_eligible :=
    (v_status in ('active', 'trialing')
      and not (v_cancel_at_period_end and v_period_end is not null and v_period_end <= now()))
    or (v_status = 'past_due');

  if v_snapshot_eligible then
    select s.external_subscription_id into v_other_active_id
    from public.subscriptions s
    where s.org_id = p_org_id
      and not (s.provider = p_provider and s.external_subscription_id = v_external_id)
      and (
        (s.status in ('active', 'trialing')
          and not (s.cancel_at_period_end
                   and s.current_period_end is not null
                   and s.current_period_end <= now()))
        or (s.status = 'past_due'
          and s.past_due_since is not null
          and s.past_due_since + pg_catalog.make_interval(days => v_grace_days) > now())
      )
    limit 1;

    if v_other_active_id is not null then
      insert into public.domain_outbox (event_type, dedupe_key, payload)
      values (
        'billing.duplicate_active_subscription',
        'billing.duplicate_active:' || p_org_id::text || ':' || p_provider::text || ':' || v_external_id,
        jsonb_build_object(
          'orgId', p_org_id,
          'provider', p_provider,
          'newSubscriptionId', v_external_id,
          'existingSubscriptionId', v_other_active_id
        )
      )
      on conflict (dedupe_key) do nothing;
    end if;
  end if;

  insert into public.subscriptions (
    org_id,
    provider,
    external_subscription_id,
    external_price_id,
    plan_price_id,
    plan,
    status,
    current_period_start,
    current_period_end,
    cancel_at_period_end,
    pending_invoice_url,
    inactivation_reason,
    updated_at
  )
  values (
    p_org_id,
    p_provider,
    v_external_id,
    v_external_price_id,
    v_plan_price_id,
    v_plan,
    v_status,
    v_period_start,
    v_period_end,
    v_cancel_at_period_end,
    v_pending_invoice_url,
    case when v_status in ('active', 'trialing') then null else v_inactivation_reason end,
    now()
  )
  on conflict (provider, external_subscription_id) do update
    set external_price_id    = excluded.external_price_id,
        plan_price_id        = coalesce(excluded.plan_price_id, public.subscriptions.plan_price_id),
        plan                 = excluded.plan,
        status               = excluded.status,
        current_period_start = excluded.current_period_start,
        current_period_end   = excluded.current_period_end,
        cancel_at_period_end = excluded.cancel_at_period_end,
        pending_invoice_url  = excluded.pending_invoice_url,
        inactivation_reason  = case
          when excluded.status in ('active', 'trialing') then null
          when v_has_inactivation then v_inactivation_reason
          else public.subscriptions.inactivation_reason
        end,
        updated_at           = now();

  for v_item in
    select value from pg_catalog.jsonb_array_elements(coalesce(p_outbox, '[]'::jsonb))
  loop
    insert into public.domain_outbox (event_type, dedupe_key, payload)
    values (
      v_item->>'event_type',
      v_item->>'dedupe_key',
      coalesce(v_item->'payload', '{}'::jsonb)
    )
    on conflict (dedupe_key) do nothing;
  end loop;
end;
$$;

-- Least-privilege execution grants on all Phase 3 RPCs (service_role only)
revoke all on function public.begin_checkout_attempt(uuid, public.billing_provider, uuid) from public, anon, authenticated;
revoke all on function public.complete_checkout_attempt(uuid, text) from public, anon, authenticated;
revoke all on function public.fail_checkout_attempt(uuid) from public, anon, authenticated;
revoke all on function public.expire_stale_checkout_attempts() from public, anon, authenticated;
revoke all on function public.register_pending_subscription(uuid, public.billing_provider, text, text, uuid, text, text) from public, anon, authenticated;
revoke all on function public.claim_billing_event(public.billing_provider, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.complete_billing_event(public.billing_provider, text) from public, anon, authenticated;
revoke all on function public.fail_billing_event(public.billing_provider, text, text, integer) from public, anon, authenticated;
revoke all on function public.claim_retryable_billing_events(integer, integer) from public, anon, authenticated;
revoke all on function public.claim_outbox_batch(integer, integer) from public, anon, authenticated;
revoke all on function public.apply_subscription_snapshot(uuid, public.billing_provider, jsonb, jsonb) from public, anon, authenticated;

grant execute on function public.begin_checkout_attempt(uuid, public.billing_provider, uuid) to service_role;
grant execute on function public.complete_checkout_attempt(uuid, text) to service_role;
grant execute on function public.fail_checkout_attempt(uuid) to service_role;
grant execute on function public.expire_stale_checkout_attempts() to service_role;
grant execute on function public.register_pending_subscription(uuid, public.billing_provider, text, text, uuid, text, text) to service_role;
grant execute on function public.claim_billing_event(public.billing_provider, text, text, jsonb) to service_role;
grant execute on function public.complete_billing_event(public.billing_provider, text) to service_role;
grant execute on function public.fail_billing_event(public.billing_provider, text, text, integer) to service_role;
grant execute on function public.claim_retryable_billing_events(integer, integer) to service_role;
grant execute on function public.claim_outbox_batch(integer, integer) to service_role;
grant execute on function public.apply_subscription_snapshot(uuid, public.billing_provider, jsonb, jsonb) to service_role;
