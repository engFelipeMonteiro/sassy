begin;

select plan(30);

-- =====================================================================
-- Setup: actors, orgs, and catalog fixture (including an inactive price)
-- =====================================================================
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
values
  ('88888888-8888-8888-8888-888888888888', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'phase3-a@test.local', '{"name":"Phase3 A"}'::jsonb, now(), now()),
  ('99999999-9999-9999-9999-999999999999', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'phase3-b@test.local', '{"name":"Phase3 B"}'::jsonb, now(), now());

insert into public.organizations (id, name, is_personal, created_by)
values
  ('10000000-0000-0000-0000-000000000001', 'Phase3 Org A', false, '88888888-8888-8888-8888-888888888888'),
  ('10000000-0000-0000-0000-000000000002', 'Phase3 Org B', false, '99999999-9999-9999-9999-999999999999');

insert into public.memberships (org_id, user_id, role)
values
  ('10000000-0000-0000-0000-000000000001', '88888888-8888-8888-8888-888888888888', 'owner'),
  ('10000000-0000-0000-0000-000000000002', '99999999-9999-9999-9999-999999999999', 'owner');

-- Seed one active Stripe price + one inactive grandfathered Stripe price
insert into public.plan_prices (id, plan_id, provider, interval, currency, amount_minor, external_price_id, active)
values
  ('20000000-0000-0000-0000-000000000001', 'starter', 'stripe', 'month', 'usd', 1900, 'price_starter_old_test', false),
  ('20000000-0000-0000-0000-000000000002', 'starter', 'stripe', 'month', 'usd', 2900, 'price_starter_cur_test', true),
  ('20000000-0000-0000-0000-000000000003', 'pro',     'stripe', 'month', 'usd', 9900, 'price_pro_cur_test',     true);

-- =====================================================================
-- 1. Catalog RLS & Server-only Table / RPC Isolation
-- =====================================================================
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

-- Test 1
select is(
  (select count(*)::int from public.plans),
  3,
  'BIL-CAT-01: anon reads all active plans'
);

-- Test 2
select is(
  (select count(*)::int from public.plan_prices where id = '20000000-0000-0000-0000-000000000001'),
  0,
  'BIL-CAT-01: inactive grandfathered plan_prices are hidden from anon'
);

-- Test 3
select ok(
  (select count(*) >= 9 from public.plan_entitlements),
  'BIL-CAT-01: anon reads plan_entitlements'
);

-- Test 4
select throws_ok(
  $$insert into public.plans (id, name, tier_rank) values ('hack', 'Hack', 99)$$,
  '42501', null,
  'BIL-CAT-01: anon cannot write to plans'
);

-- Test 5
select throws_ok(
  $$select * from public.checkout_attempts$$,
  '42501', null,
  'BIL-GW-02: anon cannot read checkout_attempts'
);

-- Test 6
select throws_ok(
  $$select * from public.domain_outbox$$,
  '42501', null,
  'BIL-WH-01: anon cannot read domain_outbox'
);

reset role;

set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"88888888-8888-8888-8888-888888888888"}';

-- Test 7
select is(
  (select count(*)::int from public.plan_prices where id in ('20000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000002')),
  1,
  'BIL-CAT-01: authenticated sees only active plan_prices'
);

-- Test 8
select throws_ok(
  $$update public.plan_prices set amount_minor = 1 where id = '20000000-0000-0000-0000-000000000002'$$,
  '42501', null,
  'BIL-CAT-01: authenticated cannot mutate plan_prices'
);

-- Test 9
select throws_ok(
  $$select * from public.checkout_attempts$$,
  '42501', null,
  'BIL-GW-02: authenticated cannot access checkout_attempts'
);

-- Test 10
select throws_ok(
  $$select * from public.domain_outbox$$,
  '42501', null,
  'BIL-WH-01: authenticated cannot access domain_outbox'
);

-- Test 11
select throws_ok(
  $$select public.claim_billing_event('stripe'::public.billing_provider, 'evt_1', 'test', '{}'::jsonb)$$,
  '42501', null,
  'BIL-WH-01: authenticated cannot call claim_billing_event'
);

-- Test 12
select throws_ok(
  $$select public.begin_checkout_attempt('10000000-0000-0000-0000-000000000001'::uuid, 'stripe'::public.billing_provider, '20000000-0000-0000-0000-000000000002'::uuid)$$,
  '42501', null,
  'BIL-GW-02: authenticated cannot call begin_checkout_attempt'
);

-- Test 13
select throws_ok(
  $$select public.apply_subscription_snapshot('10000000-0000-0000-0000-000000000001'::uuid, 'stripe'::public.billing_provider, '{}'::jsonb, '[]'::jsonb)$$,
  '42501', null,
  'BIL-WH-01: authenticated cannot call apply_subscription_snapshot'
);

reset role;

-- =====================================================================
-- 2. Partial Unique Index for Price Versioning (BIL-CAT-01)
-- =====================================================================
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

-- Test 14: Second INACTIVE historical price for same (plan, provider, interval, currency) allowed
select lives_ok(
  $$insert into public.plan_prices (plan_id, provider, interval, currency, amount_minor, external_price_id, active)
    values ('starter', 'stripe', 'month', 'usd', 1500, 'price_starter_older_test', false)$$,
  'BIL-CAT-01: multiple inactive prices allowed for same tuple (grandfathered versioning)'
);

-- Test 15: Second ACTIVE price for same tuple blocked
select throws_ok(
  $$insert into public.plan_prices (plan_id, provider, interval, currency, amount_minor, external_price_id, active)
    values ('starter', 'stripe', 'month', 'usd', 3900, 'price_starter_dup_active', true)$$,
  '23505', null,
  'BIL-CAT-01: duplicate active price for same (plan_id, provider, interval, currency) rejected'
);

-- =====================================================================
-- 3. checkout_attempts Concurrency Lock (BIL-GW-02.1)
-- =====================================================================

-- Test 16: First checkout attempt succeeds and acquires pending lock
do $$
declare
  v_res jsonb;
begin
  v_res := public.begin_checkout_attempt(
    '10000000-0000-0000-0000-000000000001'::uuid,
    'stripe'::public.billing_provider,
    '20000000-0000-0000-0000-000000000002'::uuid
  );
  perform set_config('test.attempt1_id', v_res->>'attempt_id', true);
  perform set_config('test.attempt1_status', v_res->>'status', true);
end $$;

select is(
  current_setting('test.attempt1_status'),
  'ok',
  'BIL-GW-02: first begin_checkout_attempt returns ok'
);

-- Test 17: Concurrent second attempt returns checkout_in_progress
select is(
  public.begin_checkout_attempt(
    '10000000-0000-0000-0000-000000000001'::uuid,
    'stripe'::public.billing_provider,
    '20000000-0000-0000-0000-000000000002'::uuid
  )->>'status',
  'checkout_in_progress',
  'BIL-GW-02: concurrent begin_checkout_attempt blocked with checkout_in_progress'
);

-- Force expiration of attempt1 and try again -> marks abandoned and returns ok
update public.checkout_attempts
set expires_at = now() - interval '5 minutes'
where id = current_setting('test.attempt1_id')::uuid;

do $$
declare
  v_res jsonb;
begin
  v_res := public.begin_checkout_attempt(
    '10000000-0000-0000-0000-000000000001'::uuid,
    'stripe'::public.billing_provider,
    '20000000-0000-0000-0000-000000000002'::uuid
  );
  perform set_config('test.attempt2_id', v_res->>'attempt_id', true);
  perform set_config('test.attempt2_status', v_res->>'status', true);
end $$;

-- Test 18
select is(
  current_setting('test.attempt2_status'),
  'ok',
  'BIL-GW-02: stale pending attempt is abandoned and replaced by new ok attempt'
);

-- Complete attempt2 with Stripe cs_ session id, then start attempt3 -> returns previous_external_ref
select public.complete_checkout_attempt(current_setting('test.attempt2_id')::uuid, 'cs_test_open_prev');

-- Test 19
select is(
  public.begin_checkout_attempt(
    '10000000-0000-0000-0000-000000000001'::uuid,
    'stripe'::public.billing_provider,
    '20000000-0000-0000-0000-000000000002'::uuid
  )->>'previous_external_ref',
  'cs_test_open_prev',
  'BIL-GW-02: subsequent begin_checkout_attempt returns previous completed external_ref for expiration'
);

-- Fail the pending attempt3 so Org A can cleanly test already_subscribed
update public.checkout_attempts
set status = 'failed'
where org_id = '10000000-0000-0000-0000-000000000001'::uuid
  and status = 'pending';

-- Insert active subscription with cancel_at_period_end = true and future period_end
insert into public.subscriptions (
  org_id, provider, external_subscription_id, external_price_id, plan_price_id,
  plan, status, current_period_start, current_period_end, cancel_at_period_end
)
values (
  '10000000-0000-0000-0000-000000000001', 'stripe', 'sub_cancel_pend_1', 'price_starter_cur_test',
  '20000000-0000-0000-0000-000000000002', 'starter', 'active', now() - interval '5 days',
  now() + interval '20 days', true
);

-- Test 20: active + cancel_at_period_end (still in period) must block double checkout!
select is(
  public.begin_checkout_attempt(
    '10000000-0000-0000-0000-000000000001'::uuid,
    'stripe'::public.billing_provider,
    '20000000-0000-0000-0000-000000000002'::uuid
  )->>'status',
  'already_subscribed',
  'BIL-GW-02 / C11: active + cancel_at_period_end within period blocks new checkout with already_subscribed'
);

-- =====================================================================
-- 4. Webhook Event Claim State Machine (BIL-WH-01.1)
-- =====================================================================

-- Test 21
select is(
  public.claim_billing_event('stripe'::public.billing_provider, 'evt_claim_1', 'invoice.paid', '{"ok":true}'::jsonb),
  1,
  'BIL-WH-01: first claim_billing_event returns attempts = 1'
);

-- Test 22
select is(
  public.claim_billing_event('stripe'::public.billing_provider, 'evt_claim_1', 'invoice.paid', '{"ok":true}'::jsonb),
  null::integer,
  'BIL-WH-01: duplicate claim while actively processing returns null'
);

-- Simulate stale processing lock > 5 minutes -> re-claimable (attempts = 2)
update public.billing_events
set locked_at = now() - interval '6 minutes'
where provider = 'stripe' and external_event_id = 'evt_claim_1';

-- Test 23
select is(
  public.claim_billing_event('stripe'::public.billing_provider, 'evt_claim_1', 'invoice.paid', '{"ok":true}'::jsonb),
  2,
  'BIL-WH-01: stale processing lock (>5m) allows reclaim and increments attempts to 2'
);

-- Complete event -> duplicate claim returns null
select public.complete_billing_event('stripe'::public.billing_provider, 'evt_claim_1');

-- Test 24
select is(
  public.claim_billing_event('stripe'::public.billing_provider, 'evt_claim_1', 'invoice.paid', '{"ok":true}'::jsonb),
  null::integer,
  'BIL-WH-01: completed event cannot be claimed again'
);

-- Fail another event -> reclaimable increments attempts to 2
select public.claim_billing_event('stripe'::public.billing_provider, 'evt_fail_1', 'invoice.paid', '{"x":1}'::jsonb);
select public.fail_billing_event('stripe'::public.billing_provider, 'evt_fail_1', 'temporary network error', 1);

-- Test 25
select is(
  public.claim_billing_event('stripe'::public.billing_provider, 'evt_fail_1', 'invoice.paid', '{"x":1}'::jsonb),
  2,
  'BIL-WH-01: failed event can be reclaimed and increments attempts'
);

-- =====================================================================
-- 5. apply_subscription_snapshot + Outbox Dedupe + Hijack Guard + Tier Rank
-- =====================================================================

-- Apply activation snapshot on Org B
select public.apply_subscription_snapshot(
  '10000000-0000-0000-0000-000000000002'::uuid,
  'stripe'::public.billing_provider,
  jsonb_build_object(
    'external_id', 'sub_org_b_1',
    'external_price_id', 'price_starter_cur_test',
    'plan_price_id', '20000000-0000-0000-0000-000000000002',
    'plan', 'starter',
    'status', 'active',
    'current_period_start', (now() - interval '1 day')::text,
    'current_period_end', (now() + interval '29 days')::text,
    'cancel_at_period_end', false,
    'inactivation_reason', 'user_cancel'
  ),
  jsonb_build_array(
    jsonb_build_object(
      'event_type', 'subscription.activated',
      'dedupe_key', 'subscription.activated:stripe:sub_org_b_1',
      'payload', jsonb_build_object('orgId', '10000000-0000-0000-0000-000000000002', 'plan', 'starter')
    )
  )
);

-- Test 26: active clears inactivation_reason and saves plan_price_id
select is(
  (select s.plan || ':' || coalesce(s.inactivation_reason, 'none')
   from public.subscriptions s
   where s.external_subscription_id = 'sub_org_b_1'),
  'starter:none',
  'BIL-WH-01 / BIL-GW-03: apply_subscription_snapshot persists plan and clears inactivation_reason on active'
);

-- Re-send snapshot with the same outbox dedupe_key (simulates Asaas PAYMENT_CONFIRMED -> PAYMENT_RECEIVED)
select public.apply_subscription_snapshot(
  '10000000-0000-0000-0000-000000000002'::uuid,
  'stripe'::public.billing_provider,
  jsonb_build_object(
    'external_id', 'sub_org_b_1',
    'external_price_id', 'price_starter_cur_test',
    'plan_price_id', '20000000-0000-0000-0000-000000000002',
    'plan', 'starter',
    'status', 'active',
    'current_period_start', (now() - interval '1 day')::text,
    'current_period_end', (now() + interval '29 days')::text,
    'cancel_at_period_end', false
  ),
  jsonb_build_array(
    jsonb_build_object(
      'event_type', 'subscription.activated',
      'dedupe_key', 'subscription.activated:stripe:sub_org_b_1',
      'payload', jsonb_build_object('orgId', '10000000-0000-0000-0000-000000000002', 'plan', 'starter')
    )
  )
);

-- Test 27
select is(
  (select count(*)::int from public.domain_outbox where dedupe_key = 'subscription.activated:stripe:sub_org_b_1'),
  1,
  'BIL-WH-01: domain_outbox deduplicates duplicate activation notifications by dedupe_key'
);

-- Apply a second distinct active subscription on Org B -> creates duplicate_active_subscription incident
select public.apply_subscription_snapshot(
  '10000000-0000-0000-0000-000000000002'::uuid,
  'stripe'::public.billing_provider,
  jsonb_build_object(
    'external_id', 'sub_org_b_2',
    'external_price_id', 'price_pro_cur_test',
    'plan_price_id', '20000000-0000-0000-0000-000000000003',
    'plan', 'pro',
    'status', 'active',
    'current_period_start', (now() - interval '1 day')::text,
    'current_period_end', (now() + interval '29 days')::text,
    'cancel_at_period_end', false
  ),
  '[]'::jsonb
);

-- Test 28
select is(
  (select count(*)::int
   from public.domain_outbox
   where event_type = 'billing.duplicate_active_subscription'
     and dedupe_key = 'billing.duplicate_active:10000000-0000-0000-0000-000000000002:stripe:sub_org_b_2'),
  1,
  'BIL-WH-01: apply_subscription_snapshot logs billing.duplicate_active_subscription when a second active sub appears'
);

-- Test 29: Cross-org hijacking rejected
select throws_ok(
  $$select public.apply_subscription_snapshot(
      '10000000-0000-0000-0000-000000000001'::uuid,
      'stripe'::public.billing_provider,
      jsonb_build_object(
        'external_id', 'sub_org_b_1',
        'plan', 'starter',
        'status', 'active'
      ),
      '[]'::jsonb
    )$$,
  '23514', null,
  'BIL-WH-01: apply_subscription_snapshot rejects moving an external subscription to another org'
);

-- Test 30: Custom plan inserted in public.plans works with subscriptions FK and dynamic tier_rank
insert into public.plans (id, name, tier_rank, active, sort_order)
values ('enterprise', 'Enterprise', 40, true, 4);

select public.apply_subscription_snapshot(
  '10000000-0000-0000-0000-000000000002'::uuid,
  'stripe'::public.billing_provider,
  jsonb_build_object(
    'external_id', 'sub_org_b_ent',
    'plan', 'enterprise',
    'status', 'active',
    'current_period_end', (now() + interval '30 days')::text,
    'cancel_at_period_end', false
  ),
  '[]'::jsonb
);

select is(
  public.org_plan('10000000-0000-0000-0000-000000000002'::uuid),
  'enterprise',
  'BIL-CAT-01 / SEC-DB-03: _org_effective_plan uses dynamic plans.tier_rank (enterprise rank 40 > pro rank 30)'
);

reset role;

select * from finish();

rollback;
