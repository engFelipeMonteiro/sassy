begin;

select plan(9);

insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data, created_at, updated_at)
values
  ('66666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'consent-a@test.local', '{"name":"User A"}'::jsonb, now(), now()),
  ('77777777-7777-7777-7777-777777777777', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'consent-b@test.local', '{"name":"User B"}'::jsonb, now(), now());

-- service_role writes consents for both users
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

insert into public.user_consents (user_id, terms_version, ip_hash, user_agent)
values
  ('66666666-6666-6666-6666-666666666666', '2026-12-v1', 'hash-a', 'Mozilla/5.0'),
  ('77777777-7777-7777-7777-777777777777', '2026-12-v1', 'hash-b', 'Mozilla/5.0');

reset role;

-- anon denied all access
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';

select throws_ok(
  $$select * from public.user_consents$$,
  '42501', null,
  'SEC-AUTH-04: anon cannot read user_consents'
);

select throws_ok(
  $$insert into public.user_consents (user_id, terms_version) values ('66666666-6666-6666-6666-666666666666', '2026-12-v2')$$,
  '42501', null,
  'SEC-AUTH-04: anon cannot insert into user_consents'
);

reset role;

-- authenticated user A sees ONLY own consent row and cannot write/update/delete
set local role authenticated;
set local request.jwt.claims = '{"role":"authenticated","sub":"66666666-6666-6666-6666-666666666666"}';

select is(
  (select count(*)::int from public.user_consents),
  1,
  'SEC-AUTH-04: authenticated user sees only own consent row'
);

select is(
  (select count(*)::int from public.user_consents where user_id = '77777777-7777-7777-7777-777777777777'),
  0,
  'SEC-AUTH-04: authenticated user cannot read another user consent row'
);

select throws_ok(
  $$insert into public.user_consents (user_id, terms_version) values ('66666666-6666-6666-6666-666666666666', '2026-12-v2')$$,
  '42501', null,
  'SEC-AUTH-04: authenticated user cannot directly insert own consent'
);

select throws_ok(
  $$insert into public.user_consents (user_id, terms_version) values ('77777777-7777-7777-7777-777777777777', '2026-12-v2')$$,
  '42501', null,
  'SEC-AUTH-04: authenticated user cannot insert consent for another user'
);

select throws_ok(
  $$update public.user_consents set terms_version = 'tampered'$$,
  '42501', null,
  'SEC-AUTH-04: authenticated user cannot update user_consents'
);

select throws_ok(
  $$delete from public.user_consents$$,
  '42501', null,
  'SEC-AUTH-04: authenticated user cannot delete user_consents'
);

reset role;

-- Check constraints
set local role service_role;
set local request.jwt.claims = '{"role":"service_role"}';

select throws_ok(
  $$insert into public.user_consents (user_id, terms_version) values ('66666666-6666-6666-6666-666666666666', '   ')$$,
  '23514', null,
  'SEC-AUTH-04: whitespace-only terms_version rejected by check constraint'
);

reset role;

select * from finish();

rollback;
