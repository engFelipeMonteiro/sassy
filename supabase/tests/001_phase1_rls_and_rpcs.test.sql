begin;

select plan(49);

-- =====================================================================
-- Setup: business table implementing the 4-policy RLS template + actors
-- =====================================================================
create table public._test_projects (
  id     uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  title  text not null
);

alter table public._test_projects enable row level security;
revoke all on public._test_projects from public, anon, authenticated;
grant select, insert, update, delete on public._test_projects to authenticated;
grant all on public._test_projects to service_role;

create policy "members read test projects" on public._test_projects
  for select to authenticated
  using (public.is_org_member(org_id));

create policy "active orgs create test projects" on public._test_projects
  for insert to authenticated
  with check (public.org_has_access(org_id));

create policy "active orgs update test projects" on public._test_projects
  for update to authenticated
  using (public.org_has_access(org_id))
  with check (public.org_has_access(org_id));

create policy "active orgs delete test projects" on public._test_projects
  for delete to authenticated
  using (public.org_has_access(org_id));

-- Create test users in auth.users (also exercises handle_new_user trigger)
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'owner@test.local',
   jsonb_build_object('name', repeat('A', 150) || '   '), now(), now()),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'admin1@test.local',
   '{"name":"   "}'::jsonb, now(), now()),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'admin2@test.local',
   '{"name":"Admin Two"}'::jsonb, now(), now()),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'member@test.local',
   '{"name":"Member One"}'::jsonb, now(), now()),
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'outsider@test.local',
   '{"name":"Outsider"}'::jsonb, now(), now());

-- Test 1-2: SEC-DB-04 handle_new_user sanitization (truncated <= 120, fallback from whitespace)
select is(
  (select char_length(name) from public.organizations where created_by = '11111111-1111-1111-1111-111111111111' and is_personal),
  120,
  'SEC-DB-04: handle_new_user truncates >120 char metadata name to 120'
);

select is(
  (select name from public.organizations where created_by = '22222222-2222-2222-2222-222222222222' and is_personal),
  'admin1',
  'SEC-DB-04: handle_new_user falls back to email prefix when name is whitespace'
);

-- Create two deterministic team orgs for tests:
--   org_active  = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
--   org_expired = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'
insert into public.organizations (id, name, is_personal, created_by)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Active Org', false, '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Expired Org', false, '55555555-5555-5555-5555-555555555555');

insert into public.memberships (org_id, user_id, role)
values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'owner'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'admin'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '33333333-3333-3333-3333-333333333333', 'admin'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '44444444-4444-4444-4444-444444444444', 'member'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '55555555-5555-5555-5555-555555555555', 'owner'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '44444444-4444-4444-4444-444444444444', 'member');

insert into public._test_projects (id, org_id, title)
values
  ('cccccccc-cccc-cccc-cccc-ccccccccccc1', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Active Project'),
  ('cccccccc-cccc-cccc-cccc-ccccccccccc2', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Expired Project');

-- =====================================================================
-- 1. Anon & internal function privilege checks (SEC-DB-01, AUD-TST-01)
-- =====================================================================
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

select throws_ok(
  $$select public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid)$$,
  '42501', null,
  'SEC-DB-01: anon cannot execute org_plan()'
);

select throws_ok(
  $$select public.org_has_access('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid)$$,
  '42501', null,
  'SEC-DB-01: anon cannot execute org_has_access()'
);

select throws_ok(
  $$select public._org_effective_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid)$$,
  '42501', null,
  'SEC-DB-02: anon cannot execute _org_effective_plan()'
);

select throws_ok(
  $$select public.create_organization('Anon Org')$$,
  '42501', null,
  'SEC-DB-01: anon cannot execute create_organization()'
);

select throws_ok(
  $$select * from public.organizations$$,
  '42501', null,
  'SEC-DB-06: anon cannot read organizations'
);

select throws_ok(
  $$select * from public._test_projects$$,
  '42501', null,
  'SEC-DB-06: anon cannot read business table'
);

reset role;

-- =====================================================================
-- 2. Authenticated outsider / non-member checks (SEC-DB-01, SEC-DB-02)
-- =====================================================================
set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"55555555-5555-5555-5555-555555555555"}';

select throws_ok(
  $$select public._org_effective_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid)$$,
  '42501', null,
  'SEC-DB-02: authenticated cannot execute _org_effective_plan()'
);

select throws_ok(
  $$select public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid)$$,
  '42501', null,
  'SEC-DB-01: non-member calling org_plan() raises 42501'
);

select is(
  public.org_has_access('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  false,
  'SEC-DB-02: org_has_access() returns false without raising exception for non-member'
);

-- Unfiltered UPDATE across table evaluates other orgs' rows safely without 42501
select lives_ok(
  $$update public._test_projects set title = 'Should Not Fail'$$,
  'SEC-DB-02: unfiltered UPDATE across multi-org table does not raise 42501'
);

-- SEC-DB-04: create_organization trims valid name and rejects whitespace-only
select throws_ok(
  $$select public.create_organization('   ')$$,
  '22023', null,
  'SEC-DB-04: create_organization rejects whitespace-only name'
);

select ok(
  public.create_organization('  Team Alpha  ') is not null,
  'SEC-DB-04: create_organization succeeds for trimmed name'
);

select is(
  (select name from public.organizations where name = 'Team Alpha' limit 1),
  'Team Alpha',
  'SEC-DB-04: create_organization stores trimmed name'
);

-- Server-only RPCs denied to authenticated
select throws_ok(
  $$select public.claim_trial('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid, '12ABC34501DE35', 'Alpha')$$,
  '42501', null,
  'authenticated cannot execute claim_trial()'
);

select throws_ok(
  $$select public.rate_limit_hit('k', 1, 60)$$,
  '42501', null,
  'authenticated cannot execute rate_limit_hit()'
);

reset role;

-- =====================================================================
-- 3. Service-role trial claim (alphanumeric CNPJ), griefing release & window
-- =====================================================================
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

select throws_ok(
  $$select public._org_effective_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid)$$,
  '42501', null,
  'SEC-DB-02: even service_role cannot execute internal _org_effective_plan()'
);

select is(
  public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  'expired',
  'SEC-DB-03: org without subscription or trial returns expired'
);

select is(
  public.claim_trial('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid, '12ABC34501DE35', 'ALFA INOVA LTDA'),
  'granted',
  'DOM-ORG-01: claim_trial accepts alphanumeric CNPJ and grants trial'
);

select is(
  public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  'trial',
  'DOM-ORG-01: org_plan returns trial after alphanumeric CNPJ claim'
);

select is(
  public.claim_trial('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid, '12ABC34501DE35', 'ALFA INOVA LTDA'),
  'cnpj_already_used',
  'DOM-ORG-01: duplicate claim on same alphanumeric CNPJ is blocked'
);

select is(
  public.release_trial_claim('12ABC34501DE35', 'Verified legitimate owner request #123'),
  true,
  'DOM-ORG-01: release_trial_claim releases disputed claim'
);

select is(
  (select count(*)::int from public.trial_claim_releases where cnpj = '12ABC34501DE35'),
  1,
  'DOM-ORG-01: release_trial_claim records audit entry'
);

select is(
  public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  'expired',
  'DOM-ORG-01: release_trial_claim expires trial on previously claiming org'
);

select is(
  public.claim_trial('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'::uuid, '12ABC34501DE35', 'ALFA INOVA LTDA'),
  'granted',
  'DOM-ORG-01: legitimate org can claim after audited release'
);

-- Reset bbbbbbbb back to expired for paywall tests
select is(
  public.release_trial_claim('12ABC34501DE35', 'Reset for expired paywall test'),
  true,
  'Reset trial claim for paywall tests'
);

-- Subscription window tests on org_active:
-- (a) active + cancel_at_period_end in past => expired
insert into public.subscriptions (org_id, provider, external_subscription_id, external_price_id, plan, status, current_period_end, cancel_at_period_end)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'asaas', 'sub_past_cancel', 'p1', 'pro', 'active', now() - interval '1 hour', true);

select is(
  public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  'expired',
  'SEC-DB-03: active + cancel_at_period_end with past current_period_end returns expired'
);

-- (b) past_due trigger sets past_due_since once and never pushes it forward on subsequent updates
insert into public.subscriptions (org_id, provider, external_subscription_id, external_price_id, plan, status)
values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'asaas', 'sub_past_due', 'p2', 'starter', 'past_due');

update public.subscriptions
set past_due_since = now() - interval '8 days'
where external_subscription_id = 'sub_past_due';

update public.subscriptions
set past_due_since = now(),
    updated_at = now()
where external_subscription_id = 'sub_past_due';

select is(
  public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  'expired',
  'SEC-DB-03: past_due older than 7-day grace period returns expired (and past_due_since cannot be pushed forward)'
);

-- Bring past_due within grace period (3 days) + add active starter & active pro (cancel_at_period_end future) -> tier_rank picks pro
update public.subscriptions
set status = 'active'
where external_subscription_id = 'sub_past_due';

update public.subscriptions
set current_period_end = now() + interval '5 days',
    updated_at = now() - interval '1 day'
where external_subscription_id = 'sub_past_cancel';

select is(
  public.org_plan('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid),
  'pro',
  'SEC-DB-03: tier_rank tie-breaking selects pro over newer starter subscription'
);

reset role;

-- =====================================================================
-- 4. Member active vs expired RLS behavior on business table (SEC-DB-02)
-- =====================================================================
set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"44444444-4444-4444-4444-444444444444"}';

select is(
  (select count(*)::int from public._test_projects),
  2,
  'SEC-DB-02: member can SELECT both active and expired org rows'
);

select lives_ok(
  $$insert into public._test_projects (org_id, title) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Created By Member')$$,
  'SEC-DB-02: member can INSERT into active org'
);

select throws_ok(
  $$insert into public._test_projects (org_id, title) values ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Blocked Expired')$$,
  '42501', null,
  'SEC-DB-02: member cannot INSERT into expired org'
);

select lives_ok(
  $$update public._test_projects set title = 'Updated' where id = 'cccccccc-cccc-cccc-cccc-ccccccccccc1'$$,
  'SEC-DB-02: member can UPDATE active org row'
);

-- Unfiltered DELETE affects only active org row, leaving expired row intact without error
delete from public._test_projects;

select is(
  (select count(*)::int from public._test_projects where org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
  1,
  'SEC-DB-02: expired org row is protected from DELETE'
);

-- =====================================================================
-- 5. Memberships hardening (DOM-ORG-02.1 & SEC-DB-06)
-- =====================================================================
-- Owner check first: test admin1 restrictions
set local request.jwt.claims = '{"role":"authenticated","sub":"22222222-2222-2222-2222-222222222222"}';

select throws_ok(
  $$insert into public.memberships (org_id, user_id, role) values ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '55555555-5555-5555-5555-555555555555', 'member')$$,
  '42501', null,
  'DOM-ORG-02.1: admin cannot directly INSERT into memberships'
);

select throws_ok(
  $$update public.memberships set user_id = '55555555-5555-5555-5555-555555555555' where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '44444444-4444-4444-4444-444444444444'$$,
  '42501', null,
  'SEC-DB-06: admin cannot UPDATE user_id column on memberships'
);

select throws_ok(
  $$update public.memberships set org_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '44444444-4444-4444-4444-444444444444'$$,
  '42501', null,
  'SEC-DB-06: admin cannot UPDATE org_id column on memberships'
);

select throws_ok(
  $$update public.memberships set role = 'admin' where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '44444444-4444-4444-4444-444444444444'$$,
  '42501', null,
  'SEC-DB-06: admin cannot promote member to admin'
);

-- Admin trying to demote another admin affects 0 rows under RLS
update public.memberships
set role = 'member'
where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  and user_id = '33333333-3333-3333-3333-333333333333';

select is(
  (select role::text from public.memberships where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '33333333-3333-3333-3333-333333333333'),
  'admin',
  'SEC-DB-06: admin cannot demote another admin'
);

-- Admin trying to delete another admin affects 0 rows
delete from public.memberships
where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  and user_id = '33333333-3333-3333-3333-333333333333';

select is(
  (select count(*)::int from public.memberships where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '33333333-3333-3333-3333-333333333333'),
  1,
  'SEC-DB-06: admin cannot delete another admin'
);

-- Admin CAN delete a member
delete from public.memberships
where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  and user_id = '44444444-4444-4444-4444-444444444444';

select is(
  (select count(*)::int from public.memberships where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '44444444-4444-4444-4444-444444444444'),
  0,
  'SEC-DB-06: admin can remove a member'
);

-- Owner CAN demote an admin to member (and cannot demote self / last owner)
set local request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

update public.memberships
set role = 'member'
where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  and user_id = '33333333-3333-3333-3333-333333333333';

select is(
  (select role::text from public.memberships where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '33333333-3333-3333-3333-333333333333'),
  'member',
  'SEC-DB-06: owner can demote admin to member'
);

-- Owner cannot delete self via RLS
delete from public.memberships
where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  and user_id = '11111111-1111-1111-1111-111111111111';

select is(
  (select count(*)::int from public.memberships where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '11111111-1111-1111-1111-111111111111'),
  1,
  'SEC-DB-06: owner cannot delete self via RLS'
);

reset role;

-- Service role is ALSO blocked from removing or demoting the last owner,
-- while deleting the organization itself cascades cleanly!
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

select throws_ok(
  $$delete from public.memberships where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '11111111-1111-1111-1111-111111111111'$$,
  '23514', null,
  'SEC-DB-06: trigger blocks deleting last owner even as service_role'
);

select throws_ok(
  $$update public.memberships set role = 'admin' where org_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' and user_id = '11111111-1111-1111-1111-111111111111'$$,
  '23514', null,
  'SEC-DB-06: trigger blocks demoting last owner even as service_role'
);

select lives_ok(
  $$delete from public.organizations where id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'$$,
  'SEC-DB-06: deleting organization cascades cleanly past last-owner trigger'
);

reset role;

-- Verify server-only tables are completely inaccessible to authenticated
set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"11111111-1111-1111-1111-111111111111"}';

select throws_ok(
  $$select * from public.billing_settings$$,
  '42501', null,
  'AUD-TST-01: authenticated cannot read billing_settings'
);

select throws_ok(
  $$select * from public.trial_claim_releases$$,
  '42501', null,
  'AUD-TST-01: authenticated cannot read trial_claim_releases'
);

reset role;

select * from finish();

rollback;
