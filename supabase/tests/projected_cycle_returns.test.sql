begin;
select plan(6);

insert into auth.users (id, email) values
  ('11111111-1111-4111-8111-111111111111', 'rate-admin@test.local'),
  ('22222222-2222-4222-8222-222222222222', 'rate-partner@test.local');

insert into public.profiles (id, role, access_status, legal_name, email, kyc_status) values
  ('11111111-1111-4111-8111-111111111111', 'admin', 'active', 'Rate Admin', 'rate-admin@test.local', 'verified'),
  ('22222222-2222-4222-8222-222222222222', 'investor', 'active', 'Rate Partner', 'rate-partner@test.local', 'verified');

insert into public.next_of_kin (user_id, legal_name, relationship, phone, address)
values ('22222222-2222-4222-8222-222222222222', 'Rate Kin', 'Sibling', '+256700000003', 'Kampala');

insert into public.agreement_versions
  (id, version, title, template_markdown, content_hash, is_legally_approved, approved_by, approved_at, published_at)
values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'rate-fixed', 'Fixed rate agreement',
   'Projected return of 30%.', repeat('a', 64), true, '11111111-1111-4111-8111-111111111111', now(), now()),
  ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'rate-variable', 'Cycle rate agreement',
   'Projected return of {{PROJECTED_RETURN_RATE}}.', repeat('b', 64), true, '11111111-1111-4111-8111-111111111111', now(), now());

insert into public.investment_cycles
  (id, name, opens_at, closes_at, maturity_date, capacity_ugx, status, agreement_version_id, created_by)
values ('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'Open projection test cycle', now() - interval '1 day',
  now() + interval '7 days', (date_trunc('month', now() + interval '6 months') + interval '1 month - 1 day')::date,
  10000000, 'open', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111');

select throws_ok($$
  update public.investment_cycles set projected_return_bps = 2500
  where id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
$$, '23514', 'Changing the projected return of an open cycle requires a new agreement version.',
  'an open form must be invalidated by changing the agreement version');

select lives_ok($$
  update public.investment_cycles set projected_return_bps = 2500,
    agreement_version_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  where id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
$$, 'an unused 30% cycle can move to 25% with a fresh agreement');

select throws_ok($$
  update public.investment_cycles set agreement_version_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  where id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
$$, '23514', 'A 25% cycle requires a published, approved agreement with the projected return rate field.',
  'a 25% cycle rejects a fixed-rate agreement');

select lives_ok($$
  select public.request_account_investment(
    (select id from public.investment_accounts where investor_id = '22222222-2222-4222-8222-222222222222' and is_default),
    '22222222-2222-4222-8222-222222222222', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    1000000, gen_random_uuid(), 'test-agent', '\x05', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  )
$$, 'normal reservation workflow accepts a 25% placement');

select results_eq($$
  select projected_return_bps, projected_return_ugx, projected_value_ugx
  from public.investments where cycle_id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
$$, $$values (2500, 250000::numeric, 1250000::numeric)$$, 'reservation snapshots the rate and computes profit and total');

select throws_ok($$
  update public.investment_cycles set projected_return_bps = 3000,
    agreement_version_id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  where id = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
$$, '23514', 'The projected return cannot change after investment terms have been committed.',
  'an existing reservation prevents a rate change');

select * from finish();
rollback;
