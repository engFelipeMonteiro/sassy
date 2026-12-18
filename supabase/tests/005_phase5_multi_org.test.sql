begin;

select plan(18);

-- =====================================================================
-- Setup: actors, org, memberships
-- =====================================================================
insert into auth.users (id, instance_id, aud, role, email, email_confirmed_at, raw_user_meta_data, created_at, updated_at)
values
  ('c1111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-owner@test.local',      now(), '{"name":"P5 Owner"}'::jsonb, now(), now()),
  ('c2222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-admin@test.local',      now(), '{"name":"P5 Admin"}'::jsonb, now(), now()),
  ('c3333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-member@test.local',     now(), '{"name":"P5 Member"}'::jsonb, now(), now()),
  ('c4444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-outsider@test.local',   now(), '{"name":"P5 Outsider"}'::jsonb, now(), now()),
  ('c5555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-invitee@test.local',    now(), '{"name":"P5 Invitee"}'::jsonb, now(), now()),
  ('c6666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-unverified@test.local', null,  '{"name":"P5 Unverified"}'::jsonb, now(), now()),
  ('c7777777-7777-7777-7777-777777777777', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'p5-spam@test.local',       now(), '{"name":"P5 Spam"}'::jsonb, now(), now());

insert into public.organizations (id, name, is_personal, created_by)
values
  ('d1000000-0000-0000-0000-000000000001', 'Phase5 Org', false, 'c1111111-1111-1111-1111-111111111111');

insert into public.memberships (org_id, user_id, role)
values
  ('d1000000-0000-0000-0000-000000000001', 'c1111111-1111-1111-1111-111111111111', 'owner'),
  ('d1000000-0000-0000-0000-000000000001', 'c2222222-2222-2222-2222-222222222222', 'admin'),
  ('d1000000-0000-0000-0000-000000000001', 'c3333333-3333-3333-3333-333333333333', 'member');

-- =====================================================================
-- 1. anon isolation
-- =====================================================================
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

-- Test 1
select throws_ok(
  $$select * from public.org_invitations$$,
  '42501', null,
  'DOM-ORG-02: anon cannot read org_invitations'
);

-- Test 2
select throws_ok(
  $$select public.accept_org_invitation('tok')$$,
  '42501', null,
  'DOM-ORG-02: anon cannot execute accept_org_invitation'
);

-- Test 3
select throws_ok(
  $$select public.transfer_org_ownership('d1000000-0000-0000-0000-000000000001'::uuid, 'c2222222-2222-2222-2222-222222222222'::uuid)$$,
  '42501', null,
  'DOM-ORG-02: anon cannot execute transfer_org_ownership'
);

reset role;

-- =====================================================================
-- 2. org_invitations RLS hierarchy
-- =====================================================================
set local role authenticated;

-- Test 4: outsider sees 0 rows
set local request.jwt.claims = '{"role":"authenticated","sub":"c4444444-4444-4444-4444-444444444444"}';
select is(
  (select count(*)::int from public.org_invitations where org_id = 'd1000000-0000-0000-0000-000000000001'),
  0,
  'DOM-ORG-02: non-member cannot read org_invitations'
);

-- Test 5: member sees 0 rows
set local request.jwt.claims = '{"role":"authenticated","sub":"c3333333-3333-3333-3333-333333333333"}';
select is(
  (select count(*)::int from public.org_invitations where org_id = 'd1000000-0000-0000-0000-000000000001'),
  0,
  'DOM-ORG-02: regular member cannot read org_invitations'
);

-- Test 6: admin can invite member
set local request.jwt.claims = '{"role":"authenticated","sub":"c2222222-2222-2222-2222-222222222222"}';
select lives_ok(
  $$insert into public.org_invitations (org_id, email, role, token_hash, invited_by)
    values (
      'd1000000-0000-0000-0000-000000000001',
      'p5-invitee@test.local',
      'member',
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('valid-invite-token-1', 'UTF8')), 'hex'),
      'c2222222-2222-2222-2222-222222222222'
    )$$,
  'DOM-ORG-02: admin can invite member'
);

-- Test 7: admin CANNOT invite admin
select throws_ok(
  $$insert into public.org_invitations (org_id, email, role, token_hash, invited_by)
    values (
      'd1000000-0000-0000-0000-000000000001',
      'p5-escalate@test.local',
      'admin',
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('bad-admin-token', 'UTF8')), 'hex'),
      'c2222222-2222-2222-2222-222222222222'
    )$$,
  '42501', null,
  'DOM-ORG-02: admin cannot invite another admin'
);

-- Test 8: owner CAN invite admin
set local request.jwt.claims = '{"role":"authenticated","sub":"c1111111-1111-1111-1111-111111111111"}';
select lives_ok(
  $$insert into public.org_invitations (org_id, email, role, token_hash, invited_by)
    values (
      'd1000000-0000-0000-0000-000000000001',
      'p5-unverified@test.local',
      'admin',
      pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('unverified-invite-token', 'UTF8')), 'hex'),
      'c1111111-1111-1111-1111-111111111111'
    )$$,
  'DOM-ORG-02: owner can invite admin'
);

-- Test 9: owner reads both invitations
select is(
  (select count(*)::int from public.org_invitations where org_id = 'd1000000-0000-0000-0000-000000000001'),
  2,
  'DOM-ORG-02: owner reads all invitations in org'
);

reset role;

-- Seed an expired invitation via service_role for Test 12
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';
insert into public.org_invitations (org_id, email, role, token_hash, expires_at)
values (
  'd1000000-0000-0000-0000-000000000001',
  'p5-invitee@test.local',
  'member',
  pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('expired-token-1', 'UTF8')), 'hex'),
  now() - interval '1 day'
) on conflict do nothing;
insert into public.org_invitations (org_id, email, role, token_hash, expires_at)
values (
  'd1000000-0000-0000-0000-000000000001',
  'p5-expired@test.local',
  'member',
  pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to('expired-token-2', 'UTF8')), 'hex'),
  now() - interval '1 day'
);
reset role;

-- =====================================================================
-- 3. accept_org_invitation guards
-- =====================================================================
set local role authenticated;

-- Test 10: unverified email rejected
set local request.jwt.claims = '{"role":"authenticated","sub":"c6666666-6666-6666-6666-666666666666"}';
select throws_ok(
  $$select public.accept_org_invitation('unverified-invite-token')$$,
  '42501', null,
  'DOM-ORG-02: accept_org_invitation rejects unverified email'
);

-- Test 11: mismatched email rejected
set local request.jwt.claims = '{"role":"authenticated","sub":"c4444444-4444-4444-4444-444444444444"}';
select throws_ok(
  $$select public.accept_org_invitation('valid-invite-token-1')$$,
  '42501', null,
  'DOM-ORG-02: accept_org_invitation rejects email mismatch'
);

-- Test 12: expired invitation rejected
set local request.jwt.claims = '{"role":"authenticated","sub":"c5555555-5555-5555-5555-555555555555"}';
select throws_ok(
  $$select public.accept_org_invitation('expired-token-2')$$,
  '22023', null,
  'DOM-ORG-02: accept_org_invitation rejects expired invitation'
);

-- Test 13: valid token accepted and creates membership
select is(
  public.accept_org_invitation('valid-invite-token-1'),
  'd1000000-0000-0000-0000-000000000001'::uuid,
  'DOM-ORG-02: accept_org_invitation returns org_id and joins org'
);

-- Test 14: replay rejected
select throws_ok(
  $$select public.accept_org_invitation('valid-invite-token-1')$$,
  '22023', null,
  'DOM-ORG-02: accept_org_invitation rejects replay of accepted invitation'
);

-- =====================================================================
-- 4. transfer_org_ownership
-- =====================================================================

-- Test 15: non-owner cannot transfer ownership
set local request.jwt.claims = '{"role":"authenticated","sub":"c2222222-2222-2222-2222-222222222222"}';
select throws_ok(
  $$select public.transfer_org_ownership('d1000000-0000-0000-0000-000000000001'::uuid, 'c3333333-3333-3333-3333-333333333333'::uuid)$$,
  '42501', null,
  'DOM-ORG-02: admin cannot transfer ownership'
);

-- Test 16: cannot transfer to non-member
set local request.jwt.claims = '{"role":"authenticated","sub":"c1111111-1111-1111-1111-111111111111"}';
select throws_ok(
  $$select public.transfer_org_ownership('d1000000-0000-0000-0000-000000000001'::uuid, 'c4444444-4444-4444-4444-444444444444'::uuid)$$,
  'P0002', null,
  'DOM-ORG-02: cannot transfer ownership to non-member'
);

-- Test 17: atomic swap (old owner -> admin, target -> owner)
select public.transfer_org_ownership('d1000000-0000-0000-0000-000000000001'::uuid, 'c2222222-2222-2222-2222-222222222222'::uuid);
select is(
  (select m1.role::text || ':' || m2.role::text
   from public.memberships m1
   join public.memberships m2 on m2.org_id = m1.org_id
   where m1.org_id = 'd1000000-0000-0000-0000-000000000001'
     and m1.user_id = 'c2222222-2222-2222-2222-222222222222'
     and m2.user_id = 'c1111111-1111-1111-1111-111111111111'),
  'owner:admin',
  'DOM-ORG-02: transfer_org_ownership atomically promotes new owner and demotes previous owner to admin'
);

-- =====================================================================
-- 5. create_organization internal SQL rate limit guard
-- =====================================================================
set local request.jwt.claims = '{"role":"authenticated","sub":"c7777777-7777-7777-7777-777777777777"}';

do $$
begin
  perform public.create_organization('Spam Org 1');
  perform public.create_organization('Spam Org 2');
  perform public.create_organization('Spam Org 3');
  perform public.create_organization('Spam Org 4');
  perform public.create_organization('Spam Org 5');
end $$;

-- Test 18
select throws_ok(
  $$select public.create_organization('Spam Org 6')$$,
  'P0001', null,
  'DOM-ORG-02: create_organization enforces internal SQL rate limit (5/hour)'
);

reset role;

select * from finish();

rollback;
