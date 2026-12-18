begin;

select plan(10);

-- =====================================================================
-- Setup: actors, org, billing profile, catalog prices
-- =====================================================================
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
values
  ('a1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p4-owner@test.local', '{"name":"P4 Owner"}'::jsonb, now(), now()),
  ('a2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p4-admin@test.local', '{"name":"P4 Admin"}'::jsonb, now(), now()),
  ('a3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p4-member@test.local', '{"name":"P4 Member"}'::jsonb, now(), now()),
  ('a4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p4-outsider@test.local', '{"name":"P4 Outsider"}'::jsonb, now(), now());

insert into public.organizations (id, name, is_personal, created_by)
values
  ('b1000000-0000-0000-0000-000000000001', 'Phase4 Org', false, 'a1111111-1111-1111-1111-111111111111'),
  ('b1000000-0000-0000-0000-000000000002', 'Phase4 Org 2', false, 'a4444444-4444-4444-4444-444444444444');

insert into public.memberships (org_id, user_id, role)
values
  ('b1000000-0000-0000-0000-000000000001', 'a1111111-1111-1111-1111-111111111111', 'owner'),
  ('b1000000-0000-0000-0000-000000000001', 'a2222222-2222-2222-2222-222222222222', 'admin'),
  ('b1000000-0000-0000-0000-000000000001', 'a3333333-3333-3333-3333-333333333333', 'member'),
  ('b1000000-0000-0000-0000-000000000002', 'a4444444-4444-4444-4444-444444444444', 'owner');

set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

insert into public.org_billing_profiles (org_id, tax_id, tax_id_type, updated_by)
values
  ('b1000000-0000-0000-0000-000000000001', '52998224725', 'cpf', 'a1111111-1111-1111-1111-111111111111');

reset role;

-- 1. anon denied
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

select throws_ok(
  $$select * from public.org_billing_profiles$$,
  '42501', null,
  'DOM-ORG-01.4: anon cannot read org_billing_profiles'
);

reset role;

-- 2. outsider denied (0 rows)
set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"a4444444-4444-4444-4444-444444444444"}';

select is(
  (select count(*)::int from public.org_billing_profiles where org_id = 'b1000000-0000-0000-0000-000000000001'),
  0,
  'DOM-ORG-01.4: non-member cannot read org_billing_profiles'
);

-- 3. member denied (LGPD isolation of CPF/CNPJ from non-admin org members)
set local request.jwt.claims = '{"role":"authenticated","sub":"a3333333-3333-3333-3333-333333333333"}';

select is(
  (select count(*)::int from public.org_billing_profiles where org_id = 'b1000000-0000-0000-0000-000000000001'),
  0,
  'DOM-ORG-01.4: regular member cannot read org_billing_profiles (LGPD)'
);

-- 4. admin reads own org billing profile
set local request.jwt.claims = '{"role":"authenticated","sub":"a2222222-2222-2222-2222-222222222222"}';

select is(
  (select tax_id from public.org_billing_profiles where org_id = 'b1000000-0000-0000-0000-000000000001'),
  '52998224725',
  'DOM-ORG-01.4: org admin can read org_billing_profiles'
);

-- 5. owner reads own org billing profile
set local request.jwt.claims = '{"role":"authenticated","sub":"a1111111-1111-1111-1111-111111111111"}';

select is(
  (select count(*)::int from public.org_billing_profiles where org_id = 'b1000000-0000-0000-0000-000000000001'),
  1,
  'DOM-ORG-01.4: org owner can read org_billing_profiles'
);

-- 6. owner cannot write directly (writes must go through server route)
select throws_ok(
  $$update public.org_billing_profiles set tax_id = '00000000000' where org_id = 'b1000000-0000-0000-0000-000000000001'$$,
  '42501', null,
  'DOM-ORG-01.4: owner cannot directly update org_billing_profiles'
);

reset role;

-- 7-8. Check constraints: alphanumeric CNPJ accepted, invalid CPF rejected
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

select lives_ok(
  $$insert into public.org_billing_profiles (org_id, tax_id, tax_id_type)
    values ('b1000000-0000-0000-0000-000000000002', 'AB123456000189', 'cnpj')$$,
  'DOM-ORG-01.4: org_billing_profiles accepts alphanumeric CNPJ'
);

select throws_ok(
  $$insert into public.org_billing_profiles (org_id, tax_id, tax_id_type)
    values ('b1000000-0000-0000-0000-000000000002', 'abc', 'cpf')
    on conflict (org_id) do update set tax_id = excluded.tax_id, tax_id_type = excluded.tax_id_type$$,
  '23514', null,
  'DOM-ORG-01.4: invalid CPF rejected by check constraint'
);

-- 9-10. scheduled_plan_price_id & pending_upgrade preservation in apply_subscription_snapshot
do $$
declare
  v_starter_price uuid;
  v_pro_price     uuid;
begin
  select id into v_starter_price from public.plan_prices where provider = 'asaas' and plan_id = 'starter' and interval = 'month' limit 1;
  select id into v_pro_price     from public.plan_prices where provider = 'asaas' and plan_id = 'pro'     and interval = 'month' limit 1;

  perform set_config('test.p4_starter', v_starter_price::text, true);
  perform set_config('test.p4_pro', v_pro_price::text, true);

  perform public.apply_subscription_snapshot(
    'b1000000-0000-0000-0000-000000000001'::uuid,
    'asaas'::public.billing_provider,
    jsonb_build_object(
      'external_id', 'sub_p4_sched',
      'plan_price_id', v_pro_price,
      'plan', 'pro',
      'status', 'active',
      'scheduled_plan_price_id', v_starter_price,
      'pending_upgrade_payment_id', 'pay_upg_1',
      'pending_upgrade_price_id', v_pro_price
    ),
    '[]'::jsonb
  );

  -- Partial snapshot omitting those keys must preserve scheduled_plan_price_id & pending_upgrade_payment_id
  perform public.apply_subscription_snapshot(
    'b1000000-0000-0000-0000-000000000001'::uuid,
    'asaas'::public.billing_provider,
    jsonb_build_object(
      'external_id', 'sub_p4_sched',
      'plan_price_id', v_pro_price,
      'plan', 'pro',
      'status', 'active'
    ),
    '[]'::jsonb
  );
end $$;

select is(
  (select scheduled_plan_price_id::text || ':' || pending_upgrade_payment_id
   from public.subscriptions where external_subscription_id = 'sub_p4_sched'),
  current_setting('test.p4_starter') || ':pay_upg_1',
  'BIL-GW-01: apply_subscription_snapshot preserves scheduled_plan_price_id and pending_upgrade_payment_id when omitted'
);

select public.apply_subscription_snapshot(
  'b1000000-0000-0000-0000-000000000001'::uuid,
  'asaas'::public.billing_provider,
  jsonb_build_object(
    'external_id', 'sub_p4_sched',
    'plan_price_id', current_setting('test.p4_starter'),
    'plan', 'starter',
    'status', 'canceled'
  ),
  '[]'::jsonb
);

select is(
  (select coalesce(scheduled_plan_price_id::text, 'null') || ':' || coalesce(pending_upgrade_payment_id, 'null')
   from public.subscriptions where external_subscription_id = 'sub_p4_sched'),
  'null:null',
  'BIL-GW-01: apply_subscription_snapshot clears scheduled/pending upgrade fields when canceled'
);

reset role;

select * from finish();

rollback;
