-- =====================================================================
-- Phase 4: LGPD-isolated org_billing_profiles (CPF / alphanumeric CNPJ)
--          and subscription plan-change / upgrade tracking columns
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. org_billing_profiles (DOM-ORG-01.4 — readable by owner/admin only)
-- ---------------------------------------------------------------------

create table public.org_billing_profiles (
  org_id      uuid primary key references public.organizations(id) on delete cascade,
  tax_id      text not null,
  tax_id_type text not null check (tax_id_type in ('cpf', 'cnpj')),
  updated_by  uuid references auth.users(id) on delete set null,
  updated_at  timestamptz not null default now(),
  check (
    (tax_id_type = 'cpf'  and tax_id ~ '^[0-9]{11}$') or
    (tax_id_type = 'cnpj' and tax_id ~ '^[0-9A-Z]{12}[0-9]{2}$')
  )
);

alter table public.org_billing_profiles enable row level security;

revoke all on public.org_billing_profiles from public, anon, authenticated;
grant all on public.org_billing_profiles to service_role;
grant select on public.org_billing_profiles to authenticated;

create policy "org admins read billing profile"
  on public.org_billing_profiles for select to authenticated
  using (public.has_org_role(org_id, array['owner', 'admin']::public.org_role[]));

-- ---------------------------------------------------------------------
-- 2. Plan change / prorated upgrade tracking on public.subscriptions
-- ---------------------------------------------------------------------

alter table public.subscriptions
  add column scheduled_plan_price_id    uuid references public.plan_prices(id) on delete set null,
  add column pending_upgrade_payment_id text,
  add column pending_upgrade_price_id   uuid references public.plan_prices(id) on delete set null;

create index subscriptions_pending_upgrade_idx
  on public.subscriptions (pending_upgrade_payment_id)
  where pending_upgrade_payment_id is not null;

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
  v_has_scheduled_price  boolean := p_snapshot ? 'scheduled_plan_price_id';
  v_scheduled_price_id   uuid := nullif(pg_catalog.btrim(p_snapshot->>'scheduled_plan_price_id'), '')::uuid;
  v_has_upgrade_payment  boolean := p_snapshot ? 'pending_upgrade_payment_id';
  v_upgrade_payment_id   text := nullif(pg_catalog.btrim(p_snapshot->>'pending_upgrade_payment_id'), '');
  v_has_upgrade_price    boolean := p_snapshot ? 'pending_upgrade_price_id';
  v_upgrade_price_id     uuid := nullif(pg_catalog.btrim(p_snapshot->>'pending_upgrade_price_id'), '')::uuid;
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
    scheduled_plan_price_id,
    pending_upgrade_payment_id,
    pending_upgrade_price_id,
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
    case when v_status = 'canceled' then null else v_scheduled_price_id end,
    case when v_status = 'canceled' then null else v_upgrade_payment_id end,
    case when v_status = 'canceled' then null else v_upgrade_price_id end,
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
        scheduled_plan_price_id = case
          when excluded.status = 'canceled' then null
          when v_has_scheduled_price then v_scheduled_price_id
          when coalesce(excluded.plan_price_id, public.subscriptions.plan_price_id) = public.subscriptions.scheduled_plan_price_id then null
          else public.subscriptions.scheduled_plan_price_id
        end,
        pending_upgrade_payment_id = case
          when excluded.status = 'canceled' then null
          when v_has_upgrade_payment then v_upgrade_payment_id
          else public.subscriptions.pending_upgrade_payment_id
        end,
        pending_upgrade_price_id = case
          when excluded.status = 'canceled' then null
          when v_has_upgrade_price then v_upgrade_price_id
          else public.subscriptions.pending_upgrade_price_id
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

revoke all on function public.apply_subscription_snapshot(uuid, public.billing_provider, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.apply_subscription_snapshot(uuid, public.billing_provider, jsonb, jsonb) to service_role;
