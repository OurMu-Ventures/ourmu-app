begin;
select no_plan();

-- Synthetic fixtures only.
insert into auth.users (id, email) values
  ('a0000000-0000-4000-8000-0000000000a1', 'mcp-admin@test.local'),
  ('b0000000-0000-4000-8000-0000000000b1', 'mcp-partner@test.local'),
  ('b0000000-0000-4000-8000-0000000000b2', 'mcp-other@test.local'),
  ('b0000000-0000-4000-8000-0000000000b3', 'mcp-disabled@test.local'),
  ('b0000000-0000-4000-8000-0000000000b4', 'mcp-codes@test.local'),
  ('b0000000-0000-4000-8000-0000000000b5', 'mcp-budget@test.local');
insert into public.profiles (id, role, access_status, legal_name, email, phone, kyc_status, is_test) values
  ('a0000000-0000-4000-8000-0000000000a1', 'admin', 'active', 'Agent Admin', 'mcp-admin@test.local', '+256700000901', 'verified', false),
  ('b0000000-0000-4000-8000-0000000000b1', 'investor', 'active', 'Agent Partner', 'mcp-partner@test.local', '+256700000902', 'verified', false),
  ('b0000000-0000-4000-8000-0000000000b2', 'investor', 'active', 'Other Partner', 'mcp-other@test.local', '+256700000903', 'verified', false),
  ('b0000000-0000-4000-8000-0000000000b3', 'investor', 'disabled', 'Disabled Partner', 'mcp-disabled@test.local', '+256700000904', 'verified', false),
  ('b0000000-0000-4000-8000-0000000000b4', 'investor', 'active', 'Codes Partner', 'mcp-codes@test.local', '+256700000905', 'verified', false),
  ('b0000000-0000-4000-8000-0000000000b5', 'investor', 'active', 'Budget Partner', 'mcp-budget@test.local', '+256700000906', 'verified', false);

create function pg_temp.admin() returns uuid language sql as $$ select 'a0000000-0000-4000-8000-0000000000a1'::uuid $$;
create function pg_temp.partner() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000b1'::uuid $$;
create function pg_temp.other() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000b2'::uuid $$;
create function pg_temp.disabled() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000b3'::uuid $$;
create function pg_temp.codes() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000b4'::uuid $$;
create function pg_temp.budget() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000b5'::uuid $$;
create function pg_temp.client() returns uuid language sql as $$ select 'c1000000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.client2() returns uuid language sql as $$ select 'c1000000-0000-4000-8000-000000000002'::uuid $$;
create function pg_temp.h(label text) returns text language sql as
  $$ select encode(sha256(convert_to(label, 'UTF8')), 'hex') $$;
-- Production values from src/lib/mcp/limits.ts, overridable per assertion.
create function pg_temp.limits(overrides jsonb default '{}') returns jsonb language sql as $$
  select jsonb_build_object(
    'calls_per_hour', 300, 'writes_per_hour', 60, 'failure_threshold', 3, 'failure_window_seconds', 600,
    'idempotency_window_seconds', 86400, 'in_progress_seconds', 90,
    'direct_emails_per_user_per_day', 4, 'direct_emails_per_day', 8, 'direct_emails_per_month', 160,
    'confirmation_ttl_seconds', 600, 'confirmation_max_attempts', 5,
    'code_failures_per_hour', 5, 'code_failures_per_day', 10,
    'code_emails_per_user_per_day', 3, 'code_emails_per_day', 6, 'code_emails_per_month', 120) || overrides
$$;
-- Simulate the JWT that PostgREST would set for a browser session
-- (p_client NULL) or an OAuth client token.
create function pg_temp.as_user(p_user uuid, p_client uuid default null) returns void language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true);
  perform set_config('request.jwt.claims', case when p_user is null then '' else
    (jsonb_build_object('sub', p_user, 'role', 'authenticated', 'aal', 'aal1')
      || case when p_client is null then '{}'::jsonb else jsonb_build_object('client_id', p_client, 'scope', 'email') end)::text end, true);
end;
$$;
-- A session bound to the current approval, as the exchange hooks leave it.
create function pg_temp.bound_session(p_user uuid, p_client uuid) returns uuid language plpgsql as $$
declare v_id uuid := md5(p_user::text || p_client::text)::uuid;
begin
  insert into auth.sessions (id, user_id, created_at, updated_at) values (v_id, p_user, now(), now())
  on conflict (id) do nothing;
  insert into private.mcp_oauth_sessions (session_id, user_id, client_id, exchange_xid, authorization_id, resource, grant_epoch)
  values (v_id, p_user, p_client, pg_current_xact_id(), 'fixture-' || v_id, 'https://portal.test/api/mcp',
    (select g.sessions_from from private.mcp_grants g where g.user_id = p_user and g.client_id = p_client))
  on conflict (session_id) do update set grant_epoch = excluded.grant_epoch;
  return v_id;
end;
$$;
create function pg_temp.begin_call(
  p_user uuid, p_tool text, p_kind text, p_hash text default null, p_key text default null,
  p_emails integer default 0, p_overrides jsonb default '{}', p_client uuid default pg_temp.client()
) returns jsonb language sql as $$
  select public.mcp_begin_tool_call(gen_random_uuid(), p_user, p_client, p_tool, p_kind, p_hash, p_key, p_emails,
    pg_temp.limits(p_overrides), pg_temp.bound_session(p_user, p_client))
$$;

-- ---------------------------------------------------------------------------
-- Structure and privileges
-- ---------------------------------------------------------------------------
select has_table('private', 'mcp_settings', 'kill switch table is private');
select has_table('private', 'mcp_grants', 'grants are private');
select has_table('private', 'mcp_tool_calls', 'tool calls are private');
select has_table('private', 'mcp_confirmations', 'confirmations are private');
select has_table('private', 'mcp_confirmation_failures', 'wrong-code counters are private');
select is_empty($$select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'private' and c.relname like 'mcp\_%' and c.relkind = 'r' and not c.relrowsecurity$$,
  'every agent table has RLS enabled');
select is_empty($$select table_name, grantee from information_schema.role_table_grants
  where table_schema = 'private' and table_name like 'mcp\_%'
    and grantee in ('PUBLIC', 'anon', 'authenticated', 'service_role')$$,
  'no API role can touch the agent tables directly');
select function_privs_are('public', 'mcp_get_settings', array[]::text[], 'service_role', array['EXECUTE'], 'service role reads settings');
select function_privs_are('public', 'mcp_set_settings', array['uuid','boolean','boolean','uuid'], 'service_role', array['EXECUTE'], 'service role sets settings');
select function_privs_are('public', 'mcp_resolve_grant', array['uuid','uuid','integer','uuid','text'], 'service_role', array['EXECUTE'], 'service role resolves grants');
select function_privs_are('public', 'mcp_upsert_grant', array['uuid','uuid','text','text','boolean','uuid'], 'service_role', array['EXECUTE'], 'service role records grants');
select function_privs_are('public', 'mcp_revoke_grants', array['uuid','boolean','uuid','uuid','text','uuid'], 'service_role', array['EXECUTE'], 'service role revokes grants');
select function_privs_are('public', 'mcp_list_grants', array['uuid','boolean'], 'service_role', array['EXECUTE'], 'service role lists grants');
select function_privs_are('public', 'mcp_begin_tool_call', array['uuid','uuid','uuid','text','text','text','text','integer','jsonb','uuid'], 'service_role', array['EXECUTE'], 'service role begins tool calls');
select function_privs_are('public', 'mcp_finish_tool_call', array['uuid','uuid','text','text','boolean','jsonb','integer','uuid[]'], 'service_role', array['EXECUTE'], 'service role finishes tool calls');
select function_privs_are('public', 'mcp_recent_calls', array['uuid','integer','timestamptz'], 'service_role', array['EXECUTE'], 'service role reads recent calls');
select function_privs_are('public', 'mcp_calls_for_requests', array['uuid[]'], 'service_role', array['EXECUTE'], 'service role maps audit requests to calls');
select function_privs_are('public', 'mcp_create_confirmation', array['uuid','uuid','uuid','text','text','text','text','uuid','jsonb'], 'service_role', array['EXECUTE'], 'service role creates confirmations');
select function_privs_are('public', 'mcp_discard_confirmation', array['uuid','uuid','boolean'], 'service_role', array['EXECUTE'], 'service role discards confirmations');
select function_privs_are('public', 'mcp_consume_confirmation', array['uuid','uuid','uuid','text','text','text','uuid','jsonb'], 'service_role', array['EXECUTE'], 'service role consumes confirmations');
select function_privs_are('public', 'mcp_release_confirmation', array['uuid','uuid','uuid'], 'service_role', array['EXECUTE'], 'service role releases confirmations');
select function_privs_are('public', 'mcp_prune', array['integer'], 'service_role', array['EXECUTE'], 'service role prunes');
-- From 20261223141000_mcp_consent_lookup.sql; its behaviour is in mcp_consent_lookup.test.sql.
select function_privs_are('public', 'mcp_authorization_client', array['text','uuid'], 'service_role', array['EXECUTE'], 'service role looks up a consent request');
select function_privs_are('public', 'mcp_record_oauth_approval',
  array['text','uuid','uuid','text','text','text','text','boolean','boolean','integer','uuid'],
  'service_role', array['EXECUTE'], 'service role records an OAuth authorization');
select is_empty($$select routine_name, grantee from information_schema.role_routine_grants
  where routine_schema in ('public', 'private') and routine_name like 'mcp\_%'
    and grantee in ('PUBLIC', 'anon', 'authenticated')$$,
  'browser roles cannot execute any agent function');
select is((select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname like 'mcp\_%'), 17::bigint, 'every public agent function is covered above');

-- ---------------------------------------------------------------------------
-- OAuth client tokens are refused by the database
-- ---------------------------------------------------------------------------
select is_empty($$select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity$$,
  'every table in public has RLS enabled');
select is_empty($$
  select n.nspname || '.' || c.relname
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where c.relkind in ('r', 'p') and c.relrowsecurity
    and (n.nspname = 'public' or (n.nspname = 'storage' and c.relname = 'objects'))
    and not exists (
      select 1 from pg_policy pol
      where pol.polrelid = c.oid and pol.polname = 'oauth_client_denied'
        and not pol.polpermissive and pol.polcmd = '*' and pol.polroles = '{0}'::oid[]
        and pg_get_expr(pol.polqual, pol.polrelid) = '(( SELECT (auth.jwt() ->> ''client_id''::text)) IS NULL)'
        and pg_get_expr(pol.polwithcheck, pol.polrelid) = '(( SELECT (auth.jwt() ->> ''client_id''::text)) IS NULL)')
$$, 'every RLS table in public, and storage.objects, has the restrictive oauth_client_denied policy (add it to new tables; see 20261223140000_mcp_server.sql)');
select ok(exists (select 1 from pg_policy where polrelid = 'storage.objects'::regclass and polname = 'oauth_client_denied'),
  'storage.objects refuses OAuth client tokens');

insert into storage.objects (bucket_id, name) values ('receipts', 'mcp-test/receipt.pdf');

select pg_temp.as_user(pg_temp.partner());
set local role authenticated;
select is((select count(*) from public.profiles), 1::bigint, 'a browser session still reads its own profile');
select is((select count(*) from public.audit_events where false), 0::bigint, 'a browser session can still query audit events');
reset role;
select pg_temp.as_user(pg_temp.partner(), pg_temp.client());
set local role authenticated;
select is((select count(*) from public.profiles), 0::bigint, 'an OAuth client token reads no profile, not even its own');
select is((select count(*) from public.investment_cycles), 0::bigint, 'an OAuth client token reads no cycles');
select is((select count(*) from public.bank_instructions), 0::bigint, 'an OAuth client token reads no bank instructions');
reset role;

select pg_temp.as_user(pg_temp.admin());
select ok(private.is_admin(), 'an administrator browser session is an administrator');
select ok(public.can_upload_deposit_slip('none') is false, 'upload helper still answers for a browser session');
set local role authenticated;
select ok((select count(*) from public.profiles) >= 6, 'an administrator browser session reads every profile');
select is((select count(*) from storage.objects where name = 'mcp-test/receipt.pdf'), 1::bigint,
  'an administrator browser session reads receipt files');
reset role;
select pg_temp.as_user(pg_temp.admin(), pg_temp.client());
select ok(not private.is_admin(), 'is_admin() is false for an administrator OAuth client token');
select ok(not private.is_admin(pg_temp.admin()), 'is_admin(id) is false too while the JWT carries client_id');
set local role authenticated;
select is((select count(*) from public.profiles), 0::bigint, 'an administrator OAuth client token reads no profiles');
select is((select count(*) from public.audit_events), 0::bigint, 'an administrator OAuth client token reads no audit events');
select is((select count(*) from public.jobs), 0::bigint, 'an administrator OAuth client token reads no jobs');
select is((select count(*) from public.application_invitations), 0::bigint, 'an administrator OAuth client token reads no invitations');
select is((select count(*) from storage.objects), 0::bigint, 'an administrator OAuth client token reads no stored files');
select throws_ok($$insert into storage.objects (bucket_id, name) values ('deposit-slips', 'mcp-test/slip.png')$$,
  '42501', null, 'an OAuth client token cannot upload files');
reset role;

-- The import helper refuses an OAuth client token even where it said yes before.
insert into public.import_batches (id, source_filename, source_sha256, status, partner_count, profile_count, unclaimed_count,
  cycle_count, investment_count, monthly_summary_count, principal_total_ugx, return_total_ugx, payout_total_ugx,
  staged_by, accepted_by, accepted_at)
values ('e1000000-0000-4000-8000-0000000000e1', 'mcp-test.csv', repeat('c', 64), 'accepted', 0, 0, 0, 0, 0, 0, 0, 0, 0,
  pg_temp.admin(), pg_temp.admin(), now());
select pg_temp.as_user(pg_temp.partner());
select ok(private.is_accepted_import_batch('e1000000-0000-4000-8000-0000000000e1'), 'a browser session sees an accepted import batch');
select pg_temp.as_user(pg_temp.partner(), pg_temp.client());
select ok(not private.is_accepted_import_batch('e1000000-0000-4000-8000-0000000000e1'), 'an OAuth client token does not');
select ok(not public.can_upload_deposit_slip('none'), 'the upload helper answers false for an OAuth client token');
select pg_temp.as_user(null);
select ok(private.is_admin(pg_temp.admin()), 'service-role paths that pass an explicit id are unaffected');
select ok(not private.is_admin(pg_temp.partner()), 'a partner is still not an administrator');
select set_config('request.jwt.claims', '{"role":"service_role","iss":"supabase"}', true);
select ok(private.is_admin(pg_temp.admin()), 'a service-role JWT (no client_id) still resolves administrators');
select pg_temp.as_user(null);

-- ---------------------------------------------------------------------------
-- Settings: the kill switch
-- ---------------------------------------------------------------------------
select is(public.mcp_get_settings() ->> 'enabled', 'false', 'agent access ships switched off');
select throws_ok($$select public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client(), 'Test Client', 'claude.ai', false, gen_random_uuid())$$,
  '55000', 'agent access is switched off', 'no grant can be recorded while agent access is off');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_portfolio_get', 'read') ->> 'code', 'agent_access_off',
  'tool calls are refused while agent access is off');
select throws_ok($$select public.mcp_set_settings(pg_temp.partner(), true, true, gen_random_uuid())$$,
  '42501', 'active administrator AAL2 required', 'a partner cannot switch agent access on');
select throws_ok($$select public.mcp_set_settings(pg_temp.admin(), false, true, gen_random_uuid())$$,
  '42501', 'active administrator AAL2 required', 'an administrator without two-factor cannot switch agent access on');
select throws_ok($$select public.mcp_set_settings(pg_temp.admin(), true, null, gen_random_uuid())$$,
  '22023', 'settings input is incomplete', 'settings need a value');
select is(public.mcp_set_settings(pg_temp.admin(), true, true, 'f1000000-0000-4000-8000-000000000001') ->> 'enabled', 'true',
  'an administrator with two-factor switches agent access on');
select is((select metadata from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000001'),
  '{"enabled": true, "previous_enabled": false}'::jsonb, 'the switch is audited');
select is(public.mcp_get_settings() ->> 'updated_by', pg_temp.admin()::text, 'settings record who changed them');

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) ->> 'status', 'no_grant', 'no grant before approval');
select is(public.mcp_resolve_grant(gen_random_uuid(), pg_temp.client(), 30) ->> 'status', 'no_profile', 'unknown users have no profile');
select is(public.mcp_resolve_grant(pg_temp.disabled(), pg_temp.client(), 30) ->> 'status', 'inactive', 'disabled accounts are inactive');
select throws_ok($$select public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 0)$$,
  '22023', 'grant lookup input is invalid', 'the grant age limit must be sensible');
select throws_ok($$select public.mcp_upsert_grant(pg_temp.disabled(), pg_temp.client(), 'Test Client', 'claude.ai', false, gen_random_uuid())$$,
  '42501', 'active account required', 'a disabled account cannot approve an agent');
select throws_ok($$select public.mcp_upsert_grant(pg_temp.admin(), pg_temp.client(), 'Test Client', 'claude.ai', false, gen_random_uuid())$$,
  '42501', 'two-factor authentication is required to approve agent access', 'an administrator must verify two-factor to approve');
select throws_ok($$select public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client(), 'Test Client', 'https://claude.ai/x', false, gen_random_uuid())$$,
  '22023', 'redirect host is invalid', 'the redirect host is a bare host');

select is(public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client(), E'  Test\tClient  ', 'Claude.AI', false,
  'f1000000-0000-4000-8000-000000000002') ->> 'client_name', 'TestClient', 'a partner approval is recorded with a cleaned name');
select is((select redirect_host from private.mcp_grants where user_id = pg_temp.partner()), 'claude.ai', 'the redirect host is stored lower-case');
select is((select action from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000002'),
  'mcp_grant.approved', 'approval is audited');
select is(public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client2(), '', null, false, gen_random_uuid()) ->> 'client_name',
  'Unnamed app', 'a client without a name gets a neutral label');
select lives_ok($$select public.mcp_upsert_grant(pg_temp.admin(), pg_temp.client(), 'Admin Client', 'localhost', true, gen_random_uuid())$$,
  'an administrator approval with two-factor is recorded');
select lives_ok($$select public.mcp_upsert_grant(u, pg_temp.client(), 'Test Client', 'claude.ai', false, gen_random_uuid())
  from unnest(array[pg_temp.other(), pg_temp.codes(), pg_temp.budget()]) u$$, 'other partners approve the same client');

create function pg_temp.activate_bank(p_name text, p_expected jsonb default null)
returns uuid language sql as $$
  select public.activate_bank_instructions(pg_temp.admin(), p_name, 'Test account', '001',
    null, null, 'Test instructions', gen_random_uuid(), p_expected, '{"channel":"mcp"}');
$$;
set local role service_role;
select lives_ok($$select pg_temp.activate_bank('Bank A')$$, 'bank activation succeeds');
create temp table bank_snapshot as select jsonb_build_object('id', id, 'updated_at', updated_at) as expected
from public.bank_instructions where is_active;
select lives_ok($$select pg_temp.activate_bank('Bank B')$$, 'a newer bank activation succeeds');
select throws_ok($$select pg_temp.activate_bank('Stale bank', (select expected from bank_snapshot))$$,
  '40001', 'bank instructions changed', 'a stale confirmation cannot overwrite a newer bank activation');
select throws_ok($$select pg_temp.activate_bank(null)$$, '23502', null,
  'a failed bank insert rolls back deactivation of the previous row');
select is((select bank_name from public.bank_instructions where is_active), 'Bank B',
  'the newest instructions remain active');
select is((select count(*) from public.audit_events a join public.bank_instructions b on b.id = a.entity_id
  where a.action = 'bank_instructions.activated' and b.bank_name in ('Bank A', 'Bank B') and a.metadata->>'channel' = 'mcp'),
  2::bigint, 'only successful bank activations are audited');
reset role;
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) ->> 'status', 'ok', 'an approved grant resolves');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) #>> '{profile,legal_name}', 'Agent Partner', 'the profile comes with the grant');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) #>> '{profile,role}', 'investor', 'the profile role comes from the table');
select is((select array_agg(k order by k) from jsonb_object_keys(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) -> 'profile') k),
  array['access_status','address','country','date_of_birth','district','email','id','investment_limit_ugx','is_test','kyc_status','legal_name','onboarding_completed_at','phone','role'],
  'the profile has exactly the columns the portal session loads');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) #>> '{grant,mfa_fresh}', 'false', 'a partner grant carries no two-factor');
select is(public.mcp_resolve_grant(pg_temp.admin(), pg_temp.client(), 30) #>> '{grant,mfa_fresh}', 'true', 'a fresh administrator grant is two-factor fresh');
update private.mcp_grants set mfa_verified_at = now() - interval '31 days' where user_id = pg_temp.admin();
select is(public.mcp_resolve_grant(pg_temp.admin(), pg_temp.client(), 30) #>> '{grant,mfa_fresh}', 'false', 'an old administrator approval is no longer two-factor fresh');
select is(public.mcp_resolve_grant(pg_temp.admin(), pg_temp.client(), 30) ->> 'status', 'ok', 'the stale administrator grant still resolves (partner tools keep working)');
select is(public.mcp_resolve_grant(pg_temp.admin(), pg_temp.client(), 60) #>> '{grant,mfa_fresh}', 'true', 'the age limit is the argument');

select throws_ok($$select public.mcp_revoke_grants(pg_temp.partner(), false, pg_temp.other(), null, 'nope', gen_random_uuid())$$,
  '42501', 'active administrator AAL2 required', 'a partner cannot revoke another user''s grant');
select throws_ok($$select public.mcp_revoke_grants(pg_temp.admin(), false, pg_temp.other(), null, 'nope', gen_random_uuid())$$,
  '42501', 'active administrator AAL2 required', 'an administrator without two-factor cannot revoke for others');
select throws_ok($$select public.mcp_revoke_grants(pg_temp.partner(), false, null, null, 'nope', gen_random_uuid())$$,
  '42501', 'active administrator AAL2 required', 'a partner cannot revoke everything');
select is(public.mcp_revoke_grants(pg_temp.partner(), false, pg_temp.partner(), pg_temp.client2(), '  changed my mind ',
  'f1000000-0000-4000-8000-000000000003'), 1, 'a user revokes their own grant');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client2(), 30) ->> 'status', 'revoked', 'a revoked grant resolves as revoked');
select is((select metadata ->> 'reason' from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000003'),
  'changed my mind', 'revocation is audited with its reason');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_portfolio_get', 'read', p_client => pg_temp.client2()) ->> 'code',
  'grant_missing', 'a revoked grant is refused at once');
select is(public.mcp_revoke_grants(pg_temp.partner(), false, pg_temp.partner(), pg_temp.client2(), null, gen_random_uuid()), 0,
  'revoking twice changes nothing');
select is((select count(*) from public.mcp_list_grants(pg_temp.partner())), 1::bigint, 'a user lists only their live grants');
select is((select count(*) from public.mcp_list_grants(pg_temp.partner(), true)), 2::bigint, 'revoked grants are listed on request');
select ok((select count(*) from public.mcp_list_grants()) >= 5, 'the admin list covers every user');
select is((select user_name from public.mcp_list_grants(pg_temp.other())), 'Other Partner', 'the list names the user');

-- ---------------------------------------------------------------------------
-- Revocation ends the app's sessions, and approving again does not revive a
-- session from before it.
--
-- Needs Supabase Auth's own tables (auth.sessions.oauth_client_id,
-- auth.oauth_clients). Where this database has them and lets the test write
-- fixtures, check each case; otherwise skip. At this point the partner's
-- grant for client2 is revoked and the one for client is live.
-- ---------------------------------------------------------------------------
create function pg_temp.session_fixtures() returns boolean language plpgsql as $$
begin
  if to_regclass('auth.sessions') is null or to_regclass('auth.oauth_clients') is null then
    return false;
  end if;
  begin
    execute $sql$
      insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method) values
        ('c1000000-0000-4000-8000-000000000001', 'dynamic', 'https://claude.ai/cb', 'authorization_code,refresh_token', 'Test Client', 'public', 'none'),
        ('c1000000-0000-4000-8000-000000000002', 'dynamic', 'https://claude.ai/cb', 'authorization_code,refresh_token', 'Second Client', 'public', 'none')
    $sql$;
    execute $sql$
      insert into auth.sessions (id, user_id, oauth_client_id, created_at, updated_at) values
        -- Issued before the revocation; its row outlived it (as if it could not be deleted).
        ('5e000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-0000000000b1', 'c1000000-0000-4000-8000-000000000002', now() - interval '1 hour', now()),
        -- Issued by the new approval.
        ('5e000000-0000-4000-8000-000000000002', 'b0000000-0000-4000-8000-0000000000b1', 'c1000000-0000-4000-8000-000000000002', now(), now()),
        -- The same partner's session with the other app, and their browser session.
        ('5e000000-0000-4000-8000-000000000003', 'b0000000-0000-4000-8000-0000000000b1', 'c1000000-0000-4000-8000-000000000001', now(), now()),
        ('5e000000-0000-4000-8000-000000000004', 'b0000000-0000-4000-8000-0000000000b1', null, now(), now()),
        -- Another partner's session with the same app.
        ('5e000000-0000-4000-8000-000000000005', 'b0000000-0000-4000-8000-0000000000b2', 'c1000000-0000-4000-8000-000000000002', now(), now())
    $sql$;
    return true;
  exception when others then
    -- A different Auth schema, or a role that may not write there.
    return false;
  end;
end;
$$;
create temp table mcp_session_fixtures as select pg_temp.session_fixtures() as ready;
create function pg_temp.sessions_ready() returns boolean language sql as $$ select ready from mcp_session_fixtures $$;
create function pg_temp.resolve_with(p_session uuid, p_client uuid default pg_temp.client2()) returns text language sql as
  $$ select public.mcp_resolve_grant(pg_temp.partner(), p_client, 30, p_session, 'https://portal.test/api/mcp') ->> 'status' $$;

select has_column('private', 'mcp_grants', 'sessions_from', 'a grant records when its current approval began');
select is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000001'), 'revoked',
  'a revoked grant is revoked whatever session asks');
select lives_ok($$select public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client2(), 'Again', 'claude.ai', false, gen_random_uuid())$$,
  'the partner approves the revoked app again');
select ok((select sessions_from > revoked_at_before from private.mcp_grants
  cross join (select now() as revoked_at_before) t
  where user_id = pg_temp.partner() and client_id = pg_temp.client2()),
  'approving after a revocation starts a new approval period');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client2(), 30) ->> 'status', 'ok',
  'without a session (the consent page) the grant is live again');

select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000001'), 'session_ended',
    'a session from before the revocation is still refused after the app is approved again')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000002'), 'session_ended',
    'a fresh provider session with no portal-approved authorization is refused')
  else skip('Auth session tables are not available here') end;

-- Emulate the provider exchange transaction, separately from an unbound session.
create function pg_temp.bind_session(p_authorization text, p_client uuid, p_session uuid)
returns void language plpgsql as $$
begin
  insert into auth.oauth_authorizations (id, authorization_id, client_id, user_id, redirect_uri,
    scope, resource, status, created_at, expires_at)
  values (gen_random_uuid(), p_authorization, p_client, pg_temp.partner(), 'https://claude.ai/cb',
    'email', 'https://portal.test/api/mcp', 'approved', clock_timestamp(), now() + interval '10 minutes');
  if not public.mcp_record_oauth_approval(
    p_authorization, pg_temp.partner(), p_client, 'Test Client', 'claude.ai',
    'https://claude.ai/cb', 'https://portal.test/api/mcp', true, false, 30, gen_random_uuid()
  ) then
    raise exception 'could not record fixture approval';
  end if;
  delete from auth.sessions where id = p_session;
  insert into auth.sessions (id, user_id, oauth_client_id, created_at, updated_at)
  values (p_session, pg_temp.partner(), p_client, now(), now());
  delete from auth.oauth_authorizations where authorization_id = p_authorization;
end;
$$;
do $$ begin
  if pg_temp.sessions_ready() then
    perform pg_temp.bind_session('mcp-approved-fixture-002', pg_temp.client2(), '5e000000-0000-4000-8000-000000000002');
    perform pg_temp.bind_session('mcp-approved-fixture-003', pg_temp.client(), '5e000000-0000-4000-8000-000000000003');
  end if;
end $$;
select case when pg_temp.sessions_ready() then
  is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client2(), 30,
    '5e000000-0000-4000-8000-000000000002', 'https://other.test/api/mcp') ->> 'status',
    'session_ended', 'the session is refused on a different MCP resource')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000002'), 'ok', 'a session of the new approval is accepted')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with(gen_random_uuid()), 'session_ended', 'a session Supabase Auth does not hold is refused')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000003'), 'session_ended', 'a session of another app is refused')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000004'), 'session_ended', 'a browser session is refused')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000005'), 'session_ended', 'another person''s session is refused')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000003', pg_temp.client()), 'ok',
    'the other app''s own session is accepted for its own grant')
  else skip('Auth session tables are not available here') end;

-- A silent reconnection keeps the approval period, so it does not cut off the
-- session the app already has.
create function pg_temp.silent_approval() returns boolean language plpgsql as $$
begin
  insert into auth.oauth_authorizations (id, authorization_id, client_id, user_id, redirect_uri,
    scope, resource, status, created_at, expires_at)
  values (gen_random_uuid(), 'mcp-silent-fixture-001', pg_temp.client2(), pg_temp.partner(), 'https://claude.ai/cb',
    'email', 'https://portal.test/api/mcp', 'approved', clock_timestamp(), now() + interval '10 minutes');
  return public.mcp_record_oauth_approval(
    'mcp-silent-fixture-001', pg_temp.partner(), pg_temp.client2(), 'Test Client', 'claude.ai',
    'https://claude.ai/cb', 'https://portal.test/api/mcp', false, false, 30, gen_random_uuid());
end;
$$;
select case when pg_temp.sessions_ready() then
  ok(pg_temp.silent_approval(), 'a live grant reconnects without a new approval')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000002'), 'ok',
    'a silent reconnection leaves the existing session working')
  else skip('Auth session tables are not available here') end;

-- A partner who becomes an administrator and approves the same app with
-- two-factor must not lift the session approved without it.
update public.profiles set role = 'admin' where id = pg_temp.partner();
select lives_ok($$select public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client2(), 'Again', 'claude.com', true, gen_random_uuid())$$,
  'a live grant is approved again, now with two-factor');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client2(), 30) #>> '{grant,mfa_fresh}', 'true',
  'the new approval is two-factor fresh');
select case when pg_temp.sessions_ready() then
  is(pg_temp.resolve_with('5e000000-0000-4000-8000-000000000002'), 'session_ended',
    'a session of the earlier approval does not inherit the two-factor check')
  else skip('Auth session tables are not available here') end;
update public.profiles set role = 'investor' where id = pg_temp.partner();

-- Revoking ends that app's sessions for that person at Supabase Auth, and
-- nobody else's.
select is(public.mcp_revoke_grants(pg_temp.admin(), true, pg_temp.partner(), pg_temp.client2(), 'admin revoke',
  'f1000000-0000-4000-8000-000000000004'), 1, 'an administrator with two-factor revokes a user''s grant');
select case when pg_temp.sessions_ready() then
  is((select array_agg(id order by id) from auth.sessions where id::text like '5e000000-%'),
    array['5e000000-0000-4000-8000-000000000003', '5e000000-0000-4000-8000-000000000004', '5e000000-0000-4000-8000-000000000005']::uuid[],
    'revoking ends the app''s sessions for that person and leaves every other session')
  else skip('Auth session tables are not available here') end;
select case when pg_temp.sessions_ready() then
  is((select metadata ->> 'sessions_ended' from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000004'), '2',
    'the audit event says how many sessions ended')
  else skip('Auth session tables are not available here') end;
select is((select prosecdef from pg_proc where oid = 'private.mcp_end_client_sessions(uuid,uuid)'::regprocedure), false,
  'the session helpers run only inside the grant functions');
select is_empty($$select 1 from information_schema.routine_privileges
  where routine_schema = 'private' and routine_name in ('mcp_end_client_sessions', 'mcp_client_session_started_at')
    and grantee in ('anon', 'authenticated', 'service_role', 'PUBLIC')$$,
  'no API role can call the session helpers');

-- The service role calls the functions but cannot read the tables.
set local role service_role;
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) ->> 'status', 'ok', 'service role resolves grants through the function');
select throws_ok($$select 1 from private.mcp_grants$$, '42501', null, 'service role cannot read the grants table directly');
select throws_ok($$select 1 from private.mcp_confirmations$$, '42501', null, 'service role cannot read confirmations directly');
reset role;

-- ---------------------------------------------------------------------------
-- Tool calls: validation
-- ---------------------------------------------------------------------------
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'Bad Tool', 'read')$$, '22023', 'tool call input is invalid', 'tool names are checked');
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'partner_x_update', 'write')$$, '22023', 'tool call input is invalid', 'a write needs an input hash');
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'partner_x_get', 'read', null, 'key-1')$$, '22023', 'tool call input is invalid', 'a read takes no idempotency key');
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'partner_x_get', 'read', null, null, 1)$$, '22023', 'tool call input is invalid', 'a read sends no email');
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'partner_x_update', 'write', 'not-a-hash')$$, '22023', 'tool call input is invalid', 'hashes are 64 hex characters');
select throws_ok($$select public.mcp_begin_tool_call(gen_random_uuid(), pg_temp.partner(), pg_temp.client(), 'partner_x_get', 'read', null, null, 0,
  pg_temp.limits() - 'writes_per_hour', gen_random_uuid())$$, '22023', 'agent limits are invalid', 'a missing limit refuses the call');
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'partner_x_get', 'read', p_overrides => '{"calls_per_hour": 0}')$$,
  '22023', 'agent limits are invalid', 'a zero limit refuses the call');
select throws_ok($$select pg_temp.begin_call(pg_temp.partner(), 'partner_x_get', 'read', p_overrides => '{"calls_per_hour": "many"}')$$,
  '22023', 'agent limits are invalid', 'a malformed limit refuses the call');
select throws_ok($$select public.mcp_begin_tool_call(gen_random_uuid(), pg_temp.partner(), pg_temp.client(), 'partner_x_get', 'read', null, null, 0,
  pg_temp.limits(), null)$$, '22023', 'tool call input is invalid', 'a call needs its session');
-- The app is approved again after the endpoint accepted the request, before the
-- tool starts: the older session must not run under the new approval.
create temp table mcp_race on commit drop as select pg_temp.bound_session(pg_temp.partner(), pg_temp.client()) as session_id;
select lives_ok($$select public.mcp_upsert_grant(pg_temp.partner(), pg_temp.client(), 'Again', 'claude.ai', false, gen_random_uuid())$$,
  'the app is approved again while a request is in flight');
select is(public.mcp_begin_tool_call(gen_random_uuid(), pg_temp.partner(), pg_temp.client(), 'partner_x_update', 'write', pg_temp.h('race'), 'race-key', 0,
  pg_temp.limits(), (select session_id from mcp_race)) ->> 'code', 'grant_missing', 'a session of the earlier approval cannot start a tool');
update private.mcp_grants set refusals = 0, last_refusal_code = null, last_refused_at = null
  where user_id = pg_temp.partner() and client_id = pg_temp.client();
select is((select count(*) from private.mcp_tool_calls), 0::bigint, 'refused and invalid calls leave no rows');

-- ---------------------------------------------------------------------------
-- Tool calls: begin, finish, rate limits
-- ---------------------------------------------------------------------------
create temp table mcp_t (name text primary key, value jsonb) on commit drop;
insert into mcp_t values ('read', public.mcp_begin_tool_call('d1000000-0000-4000-8000-000000000001', pg_temp.partner(), pg_temp.client(),
  'partner_portfolio_get', 'read', null, null, 0, pg_temp.limits(),
  pg_temp.bound_session(pg_temp.partner(), pg_temp.client())));
select is((select value ->> 'status' from mcp_t where name = 'read'), 'started', 'a read call starts');
select is((select outcome from private.mcp_tool_calls where request_id = 'd1000000-0000-4000-8000-000000000001'), 'started', 'the call is recorded as started');
select ok((select last_used_at is not null from private.mcp_grants where user_id = pg_temp.partner() and client_id = pg_temp.client()),
  'the grant records its last use');
select throws_ok($$select public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'read'), pg_temp.partner(), 'started')$$,
  '22023', 'tool call outcome is invalid', 'finish needs a final outcome');
select ok(not public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'read'), pg_temp.other(), 'ok'),
  'another user cannot finish the call');
select ok(public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'read'), pg_temp.partner(), 'ok',
  'ignored', true, '{"rows": 3}', null, array['d1000000-0000-4000-8000-0000000000aa']::uuid[]), 'the call finishes');
select ok(not public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'read'), pg_temp.partner(), 'error'),
  'a call finishes once only');
select is((select row(outcome, error_code, retryable, result_ref, finished_at is not null)::text from private.mcp_tool_calls
  where request_id = 'd1000000-0000-4000-8000-000000000001'), row('ok', null::text, false, '{"rows": 3}'::jsonb, true)::text,
  'an ok outcome keeps its result and no error');

-- All calls per hour.
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_portfolio_get', 'read', p_overrides => '{"calls_per_hour": 2}') ->> 'status', 'started',
  'the second call fits a limit of two');
insert into mcp_t values ('calls', pg_temp.begin_call(pg_temp.partner(), 'partner_portfolio_get', 'read', p_overrides => '{"calls_per_hour": 2}'));
select is((select value ->> 'code' from mcp_t where name = 'calls'), 'rate_limited_calls', 'the third call in the hour is refused');
select ok((select (value ->> 'retry_after_seconds')::integer between 3500 and 3600 from mcp_t where name = 'calls'),
  'the refusal says when to retry');
select is((select count(*) from private.mcp_tool_calls where user_id = pg_temp.partner()), 2::bigint, 'the refused call left no row');
select is((select row(refusals, last_refusal_code)::text from private.mcp_grants where user_id = pg_temp.partner() and client_id = pg_temp.client()),
  row(1, 'rate_limited_calls')::text, 'the refusal is counted on the grant');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_portfolio_get', 'read', p_overrides => '{"calls_per_hour": 2}') ->> 'status', 'started',
  'limits are per user');
update private.mcp_tool_calls set created_at = created_at - interval '61 minutes' where user_id = pg_temp.partner();
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_portfolio_get', 'read', p_overrides => '{"calls_per_hour": 2}') ->> 'status', 'started',
  'calls older than an hour no longer count');

-- Writes per hour.
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_profile_update', 'write', pg_temp.h('w1'), p_overrides => '{"writes_per_hour": 2}') ->> 'status',
  'started', 'the first write starts');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_profile_update', 'write', pg_temp.h('w2'), p_overrides => '{"writes_per_hour": 2}') ->> 'status',
  'started', 'the second write starts');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_profile_update', 'write', pg_temp.h('w3'), p_overrides => '{"writes_per_hour": 2}') ->> 'code',
  'rate_limited_writes', 'the third write in the hour is refused');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_portfolio_get', 'read', p_overrides => '{"writes_per_hour": 2}') ->> 'status',
  'started', 'reads continue when writes are limited');
select is((select writes_last_hour from public.mcp_list_grants(pg_temp.partner())), 2, 'the grant list shows recent writes');
select is((select calls_last_hour from public.mcp_list_grants(pg_temp.partner())), 4, 'the grant list shows recent calls');

-- ---------------------------------------------------------------------------
-- Tool calls: idempotency
-- ---------------------------------------------------------------------------
insert into mcp_t values ('idem', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-a'), 'key-1'));
select is((select value ->> 'status' from mcp_t where name = 'idem'), 'started', 'a keyed write starts');
insert into mcp_t values ('idem-busy', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-a'), 'key-1'));
select is((select value ->> 'code' from mcp_t where name = 'idem-busy'), 'idempotency_in_progress', 'the same key is refused while the first call runs');
select ok((select (value ->> 'retry_after_seconds')::integer between 1 and 90 from mcp_t where name = 'idem-busy'), 'with a short retry time');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-b'), 'key-1') ->> 'code',
  'idempotency_conflict', 'the same key with different arguments is a conflict');
select ok(public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'idem'), pg_temp.other(), 'ok',
  null, false, '{"investment_id": "11111111-1111-4111-8111-111111111111"}'), 'the keyed write finishes');
insert into mcp_t values ('idem-replay', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-a'), 'key-1'));
select is((select value ->> 'status' from mcp_t where name = 'idem-replay'), 'replay', 'a repeat returns the first outcome');
select is((select value #>> '{original,result_ref,investment_id}' from mcp_t where name = 'idem-replay'), '11111111-1111-4111-8111-111111111111',
  'with the first result');
select is((select value #>> '{original,outcome}' from mcp_t where name = 'idem-replay'), 'ok', 'and the first outcome');
select is((select outcome from private.mcp_tool_calls where id = (select (value ->> 'call_id')::uuid from mcp_t where name = 'idem-replay')),
  'replayed', 'the repeat is logged as a replay');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_other_tool', 'write', pg_temp.h('invest-a'), 'key-1') ->> 'status', 'started',
  'keys are per tool');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_investment_request', 'write', pg_temp.h('invest-a'), 'key-1') ->> 'status', 'started',
  'keys are per user');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-a'), 'key-1',
  p_overrides => '{"writes_per_hour": 1}') ->> 'status', 'replay', 'a replay does not act, so the write limit does not stop it');

-- A call that never recorded an outcome may have acted.
insert into mcp_t values ('idem-lost', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-c'), 'key-2'));
update private.mcp_tool_calls set created_at = created_at - interval '5 minutes'
  where id = (select (value ->> 'call_id')::uuid from mcp_t where name = 'idem-lost');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-c'), 'key-2') ->> 'code',
  'idempotency_unknown', 'a call that never finished is not run again under its key');

-- Errors: a final error is replayed, a retryable one runs again.
insert into mcp_t values ('idem-err', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-d'), 'key-3'));
select ok(public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'idem-err'), pg_temp.other(), 'error',
  'capacity_exceeded', false, '{"message": "Cycle capacity exceeded."}'), 'a final error is recorded');
insert into mcp_t values ('idem-err-replay', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-d'), 'key-3'));
select is((select value #>> '{original,error_code}' from mcp_t where name = 'idem-err-replay'), 'capacity_exceeded', 'a final error is replayed');
insert into mcp_t values ('idem-retry', pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-e'), 'key-4'));
select ok(public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'idem-retry'), pg_temp.other(), 'error',
  'temporarily_unavailable', true), 'a retryable error is recorded');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_investment_request', 'write', pg_temp.h('invest-e'), 'key-4') ->> 'status', 'started',
  'a retryable error runs again under the same key');

-- confirmation_required and confirmation_rejected are never idempotent outcomes.
insert into mcp_t values ('idem-step', pg_temp.begin_call(pg_temp.other(), 'partner_terms_accept', 'write', pg_temp.h('terms'), 'key-5'));
select ok(public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'idem-step'), pg_temp.other(),
  'confirmation_rejected', 'wrong_code', false, '{"secret": "never stored"}'), 'a rejected code is recorded');
select is((select row(idempotency_key, result_ref)::text from private.mcp_tool_calls
  where id = (select (value ->> 'call_id')::uuid from mcp_t where name = 'idem-step')), row(null::text, null::jsonb)::text,
  'a rejected code keeps no key and no result');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_terms_accept', 'write', pg_temp.h('terms'), 'key-5') ->> 'status', 'started',
  'so the same key works with the right code');
select ok(public.mcp_finish_tool_call(
  (pg_temp.begin_call(pg_temp.other(), 'partner_terms_accept', 'write', pg_temp.h('terms-2'), 'key-6') ->> 'call_id')::uuid,
  pg_temp.other(), 'confirmation_required'), 'a step-1 outcome is recorded');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_terms_accept', 'write', pg_temp.h('terms-2'), 'key-6') ->> 'status', 'started',
  'confirmation_required is never replayed');
select ok(public.mcp_finish_tool_call(
  (pg_temp.begin_call(pg_temp.other(), 'partner_big_result', 'write', pg_temp.h('big')) ->> 'call_id')::uuid,
  pg_temp.other(), 'ok', null, false, jsonb_build_object('blob', repeat('x', 40000))), 'an oversized result does not fail the call');
select is((select result_ref from private.mcp_tool_calls where tool = 'partner_big_result'), '{"omitted": "too_large"}'::jsonb,
  'an oversized result is not stored');

-- ---------------------------------------------------------------------------
-- Tool calls: the same write failing repeatedly
-- ---------------------------------------------------------------------------
select ok(public.mcp_finish_tool_call(
  (pg_temp.begin_call(pg_temp.codes(), 'partner_profile_update', 'write', pg_temp.h('fail')) ->> 'call_id')::uuid,
  pg_temp.codes(), 'error', 'invalid_phone') and public.mcp_finish_tool_call(
  (pg_temp.begin_call(pg_temp.codes(), 'partner_profile_update', 'write', pg_temp.h('fail')) ->> 'call_id')::uuid,
  pg_temp.codes(), 'error', 'invalid_phone'), 'the same write fails twice');
select ok(public.mcp_finish_tool_call(
  (pg_temp.begin_call(pg_temp.codes(), 'partner_profile_update', 'write', pg_temp.h('fail')) ->> 'call_id')::uuid,
  pg_temp.codes(), 'error', 'invalid_phone'), 'and a third time');
insert into mcp_t values ('fail', pg_temp.begin_call(pg_temp.codes(), 'partner_profile_update', 'write', pg_temp.h('fail')));
select is((select value ->> 'code' from mcp_t where name = 'fail'), 'repeated_failure', 'the fourth identical attempt is refused');
select ok((select (value ->> 'retry_after_seconds')::integer between 540 and 600 from mcp_t where name = 'fail'), 'for ten minutes');
select is(pg_temp.begin_call(pg_temp.codes(), 'partner_profile_update', 'write', pg_temp.h('fixed')) ->> 'status', 'started',
  'different arguments are not refused');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_profile_update', 'write', pg_temp.h('fail')) ->> 'status', 'started',
  'another user is not refused');
update private.mcp_tool_calls set finished_at = finished_at - interval '11 minutes'
  where user_id = pg_temp.codes() and input_hash = pg_temp.h('fail');
select is(pg_temp.begin_call(pg_temp.codes(), 'partner_profile_update', 'write', pg_temp.h('fail')) ->> 'status', 'started',
  'the refusal ends after the window');

-- ---------------------------------------------------------------------------
-- Tool calls: direct email budget (emails, not calls)
-- ---------------------------------------------------------------------------
insert into mcp_t values ('mail', pg_temp.begin_call(pg_temp.budget(), 'partner_email_add', 'write', pg_temp.h('m1'), null, 3));
select is((select value ->> 'status' from mcp_t where name = 'mail'), 'started', 'a call reserving three emails starts');
select is(pg_temp.begin_call(pg_temp.budget(), 'partner_email_add', 'write', pg_temp.h('m2'), null, 2) ->> 'code',
  'email_budget_user_day', 'two more would pass the user''s four a day');
select ok((pg_temp.begin_call(pg_temp.budget(), 'partner_email_add', 'write', pg_temp.h('m2'), null, 2) ->> 'retry_after_seconds')::integer
  between 61 and 86460, 'the refusal lasts until the next UTC day');
select ok(public.mcp_finish_tool_call((select (value ->> 'call_id')::uuid from mcp_t where name = 'mail'), pg_temp.budget(), 'ok',
  null, false, null, 1), 'the call reports one email really sent');
select is((select direct_emails from private.mcp_tool_calls where id = (select (value ->> 'call_id')::uuid from mcp_t where name = 'mail')), 1,
  'the reservation drops to what was sent');
select is(pg_temp.begin_call(pg_temp.budget(), 'partner_email_add', 'write', pg_temp.h('m2'), null, 2) ->> 'status', 'started',
  'which frees room for the next call');
select is(pg_temp.begin_call(pg_temp.other(), 'partner_email_add', 'write', pg_temp.h('m3'), null, 4) ->> 'status', 'started',
  'another user reserves four (seven in all)');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_email_add', 'write', pg_temp.h('m4'), null, 2) ->> 'code',
  'email_budget_day', 'two more would pass eight a day across all agents');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_email_add', 'write', pg_temp.h('m4'), null, 1) ->> 'status', 'started',
  'one more reaches exactly eight');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_profile_update', 'write', pg_temp.h('m5')) ->> 'status', 'started',
  'writes that send nothing continue');
update private.mcp_tool_calls set created_at = created_at - interval '2 days' where direct_emails > 0;
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_email_add', 'write', pg_temp.h('m6'), null, 1,
  '{"direct_emails_per_month": 8}') ->> 'code', 'email_budget_month', 'earlier days count toward the monthly budget');
select is(pg_temp.begin_call(pg_temp.partner(), 'partner_email_add', 'write', pg_temp.h('m6'), null, 1) ->> 'status', 'started',
  'a new day has a new daily budget');

-- ---------------------------------------------------------------------------
-- Confirmations
-- ---------------------------------------------------------------------------
create function pg_temp.create_conf(p_id uuid, p_user uuid, p_tool text, p_hash text, p_code text, p_overrides jsonb default '{}')
returns jsonb language sql as $$
  select public.mcp_create_confirmation(p_id, p_user, pg_temp.client(), p_tool, p_hash, 'Change bank account from A to B', pg_temp.h(p_code),
    gen_random_uuid(), pg_temp.limits(p_overrides))
$$;
create function pg_temp.consume(p_id uuid, p_user uuid, p_tool text, p_hash text, p_code text, p_request uuid default gen_random_uuid(),
  p_overrides jsonb default '{}')
returns jsonb language sql as $$
  select public.mcp_consume_confirmation(p_id, p_user, pg_temp.client(), p_tool, p_hash, pg_temp.h(p_code), p_request, pg_temp.limits(p_overrides))
$$;

select throws_ok($$select public.mcp_create_confirmation(gen_random_uuid(), pg_temp.codes(), pg_temp.client(), 'partner_terms_accept',
  pg_temp.h('i1'), '   ', pg_temp.h('c'), gen_random_uuid(), pg_temp.limits())$$, '22023', 'confirmation input is invalid', 'a confirmation needs a summary');
select throws_ok($$select public.mcp_create_confirmation(gen_random_uuid(), pg_temp.codes(), pg_temp.client(), 'partner_terms_accept',
  pg_temp.h('i1'), 'Summary', pg_temp.h('c'), gen_random_uuid(), pg_temp.limits() - 'code_emails_per_day')$$, '22023', 'agent limits are invalid',
  'a confirmation needs every limit');
select is(public.mcp_create_confirmation(gen_random_uuid(), pg_temp.codes(), pg_temp.client2(), 'partner_terms_accept',
  pg_temp.h('i1'), 'Summary', pg_temp.h('c'), gen_random_uuid(), pg_temp.limits()) ->> 'code', 'grant_missing', 'no confirmation without a live grant');

insert into mcp_t values ('c1', pg_temp.create_conf('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1'), '11111111'));
select is((select value ->> 'status' from mcp_t where name = 'c1'), 'created', 'a confirmation is created');
select is((select value ->> 'method' from mcp_t where name = 'c1'), 'email_code', 'the method is an emailed code');
select ok((select (value ->> 'expires_at')::timestamptz between now() + interval '9 minutes' and now() + interval '11 minutes' from mcp_t where name = 'c1'),
  'it lasts ten minutes');
insert into mcp_t values ('c1-again', pg_temp.create_conf('cf000000-0000-4000-8000-000000000002', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1'), '22222222'));
select is((select value ->> 'status' from mcp_t where name = 'c1-again'), 'reused', 'the same input reuses the pending confirmation (no second email)');
select is((select value ->> 'confirmation_id' from mcp_t where name = 'c1-again'), 'cf000000-0000-4000-8000-000000000001', 'with the first id');
select is((select count(*) from private.mcp_confirmations where user_id = pg_temp.codes()), 1::bigint, 'and no new row');

select is(pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.other(), 'partner_terms_accept', pg_temp.h('i1'), '11111111') ->> 'status',
  'not_found', 'another user cannot use the confirmation');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_other_tool', pg_temp.h('i1'), '11111111') ->> 'status',
  'not_found', 'another tool cannot use the confirmation');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1-changed'), '11111111') ->> 'status',
  'input_changed', 'changed arguments or state need a new code');
select is((select attempts from private.mcp_confirmations where id = 'cf000000-0000-4000-8000-000000000001'), 0, 'which uses no attempt');
insert into mcp_t values ('c1-wrong', pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1'), '00000000'));
select is((select value ->> 'status' from mcp_t where name = 'c1-wrong'), 'wrong_code', 'a wrong code is refused');
select is((select value ->> 'attempts_left' from mcp_t where name = 'c1-wrong'), '4', 'with four attempts left');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1'), '11111111',
  'f1000000-0000-4000-8000-000000000010') ->> 'status', 'consumed', 'the right code is accepted');
select is((select metadata ->> 'tool' from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000010'
  and action = 'mcp_confirmation.consumed'), 'partner_terms_accept', 'the consumed confirmation is audited under the call''s request id');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1'), '11111111') ->> 'status',
  'used', 'a code works once');

-- A retryable failure keeps the confirmation valid.
select ok(not public.mcp_release_confirmation('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), gen_random_uuid()),
  'only the request that claimed it can release it');
select ok(public.mcp_release_confirmation('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'f1000000-0000-4000-8000-000000000010'),
  'the claiming request releases it after a retryable failure');
select is((select count(*) from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000010'
  and action = 'mcp_confirmation.released'), 1::bigint, 'the release is audited');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000001', pg_temp.codes(), 'partner_terms_accept', pg_temp.h('i1'), '11111111') ->> 'status',
  'consumed', 'the same code then works again');
select is((select attempts from private.mcp_confirmations where id = 'cf000000-0000-4000-8000-000000000001'), 3, 'every claim used an attempt');

-- A different input replaces the pending confirmation.
insert into mcp_t values ('c2', pg_temp.create_conf('cf000000-0000-4000-8000-000000000003', pg_temp.codes(), 'partner_email_add', pg_temp.h('i2'), '33333333'));
insert into mcp_t values ('c3', pg_temp.create_conf('cf000000-0000-4000-8000-000000000004', pg_temp.codes(), 'partner_email_add', pg_temp.h('i3'), '44444444'));
select is((select value ->> 'status' from mcp_t where name = 'c3'), 'created', 'a different input makes a new confirmation');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000003', pg_temp.codes(), 'partner_email_add', pg_temp.h('i2'), '33333333') ->> 'status',
  'superseded', 'and the old one stops working');
select is((select count(*) from private.mcp_confirmations where user_id = pg_temp.codes() and used_at is null and invalidated_at is null), 1::bigint,
  'one pending confirmation per user and tool');
-- A newer pending confirmation blocks releasing an older claim.
update private.mcp_confirmations set used_at = now(), used_request_id = 'f1000000-0000-4000-8000-000000000011',
  invalidated_at = null, invalidated_reason = null where id = 'cf000000-0000-4000-8000-000000000003';
select ok(not public.mcp_release_confirmation('cf000000-0000-4000-8000-000000000003', pg_temp.codes(), 'f1000000-0000-4000-8000-000000000011'),
  'a claim is not released over a newer pending confirmation');

-- Expiry.
update private.mcp_confirmations set created_at = created_at - interval '11 minutes', expires_at = expires_at - interval '11 minutes'
  where id = 'cf000000-0000-4000-8000-000000000004';
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000004', pg_temp.codes(), 'partner_email_add', pg_temp.h('i3'), '44444444') ->> 'status',
  'expired', 'a code expires after ten minutes');

-- Code email budget: three a day per user (two used above, the reuse sent nothing).
select is((select count(*) from private.mcp_confirmations where user_id = pg_temp.codes() and email_counted), 3::bigint, 'three code emails counted so far');
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000005', pg_temp.codes(), 'partner_email_add', pg_temp.h('i4'), '55555555') ->> 'code',
  'code_budget_user_day', 'a fourth code email in a day is refused for the user');
select ok(public.mcp_discard_confirmation('cf000000-0000-4000-8000-000000000003', pg_temp.codes(), true) is false, 'only pending confirmations are discarded');
insert into mcp_t values ('c6', pg_temp.create_conf('cf000000-0000-4000-8000-000000000006', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), '66666666'));
select ok(public.mcp_discard_confirmation('cf000000-0000-4000-8000-000000000006', pg_temp.budget(), true), 'a confirmation whose email failed is discarded');
select is((select row(email_counted, invalidated_reason)::text from private.mcp_confirmations where id = 'cf000000-0000-4000-8000-000000000006'),
  row(false, 'email_failed')::text, 'and its email is given back to the budget');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000006', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), '66666666') ->> 'status',
  'superseded', 'a discarded confirmation cannot be used');
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000007', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), '77777777',
  '{"code_emails_per_day": 3}') ->> 'code', 'code_budget_day', 'the daily code budget is shared by all agents');
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000007', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), '77777777',
  '{"code_emails_per_month": 3}') ->> 'code', 'code_budget_month', 'the monthly code budget is shared by all agents');
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000007', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), '77777777') ->> 'status',
  'created', 'within the budgets a new confirmation is created');

-- Attempts per confirmation, and the per-user wrong-code lock.
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000007', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), 'bad', p_overrides => '{"confirmation_max_attempts": 2}') ->> 'status',
  'wrong_code', 'first wrong code');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000007', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), 'bad', p_overrides => '{"confirmation_max_attempts": 2}') ->> 'status',
  'exhausted', 'the last attempt exhausts the confirmation');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000007', pg_temp.budget(), 'partner_email_add', pg_temp.h('i5'), '77777777') ->> 'status',
  'exhausted', 'after which even the right code is refused');
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000008', pg_temp.budget(), 'partner_terms_accept', pg_temp.h('i6'), '88888888') ->> 'status',
  'created', 'the user starts another confirmation');
select is((select array_agg(pg_temp.consume('cf000000-0000-4000-8000-000000000008', pg_temp.budget(), 'partner_terms_accept', pg_temp.h('i6'), 'bad') ->> 'status')
  from generate_series(1, 2)), array['wrong_code', 'wrong_code'], 'two more wrong codes (four in the hour)');
insert into mcp_t values ('lock', pg_temp.consume('cf000000-0000-4000-8000-000000000008', pg_temp.budget(), 'partner_terms_accept', pg_temp.h('i6'), 'bad',
  'f1000000-0000-4000-8000-000000000012'));
select is((select value ->> 'status' from mcp_t where name = 'lock'), 'locked', 'the fifth wrong code in an hour locks critical tools for the user');
select ok((select (value ->> 'retry_after_seconds')::integer between 1 and 3600 from mcp_t where name = 'lock'), 'for up to an hour');
select is((select count(*) from public.audit_events where request_id = 'f1000000-0000-4000-8000-000000000012' and action = 'mcp_confirmation.locked'),
  1::bigint, 'the lock is audited');
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000008', pg_temp.budget(), 'partner_terms_accept', pg_temp.h('i6'), '88888888') ->> 'status',
  'locked', 'while locked even the right code is refused');
select is((select attempts from private.mcp_confirmations where id = 'cf000000-0000-4000-8000-000000000008'), 3, 'and uses no attempt');
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000009', pg_temp.budget(), 'partner_other_tool', pg_temp.h('i7'), '99999999') ->> 'code',
  'confirmation_locked', 'no new confirmation while locked');
select is(pg_temp.begin_call(pg_temp.budget(), 'partner_profile_update', 'write', pg_temp.h('after-lock')) ->> 'status', 'started',
  'other tools keep working while critical tools are locked');
update private.mcp_confirmation_failures set failed_at = failed_at - interval '61 minutes' where user_id = pg_temp.budget();
select is(pg_temp.consume('cf000000-0000-4000-8000-000000000008', pg_temp.budget(), 'partner_terms_accept', pg_temp.h('i6'), '88888888') ->> 'status',
  'consumed', 'the hourly lock ends after an hour');
insert into private.mcp_confirmation_failures (user_id, confirmation_id, failed_at)
  select pg_temp.budget(), 'cf000000-0000-4000-8000-000000000008', now() - interval '3 hours' from generate_series(1, 5);
select is(pg_temp.create_conf('cf000000-0000-4000-8000-000000000009', pg_temp.budget(), 'partner_other_tool', pg_temp.h('i7'), '99999999',
  '{"code_emails_per_user_per_day": 9}') ->> 'code', 'confirmation_locked', 'ten wrong codes in a day lock critical tools too');

-- Revoking a grant kills its pending confirmations.
insert into mcp_t values ('c10', pg_temp.create_conf('cf000000-0000-4000-8000-000000000010', pg_temp.other(), 'partner_terms_accept', pg_temp.h('i8'), '10101010'));
select is(public.mcp_revoke_grants(pg_temp.other(), false, pg_temp.other(), pg_temp.client(), null, gen_random_uuid()), 1, 'the user revokes the client');
select is((select invalidated_reason from private.mcp_confirmations where id = 'cf000000-0000-4000-8000-000000000010'), 'grant_revoked',
  'pending confirmations end with the grant');

-- ---------------------------------------------------------------------------
-- Trail, audit marker, kill switch, retention
-- ---------------------------------------------------------------------------
select ok((select count(*) from public.mcp_recent_calls()) >= 20, 'recent calls are listed for the admin panel');
select is((select count(*) from public.mcp_recent_calls(null, 5)), 5::bigint, 'the list honours its limit');
select is((select count(*) from public.mcp_recent_calls(pg_temp.disabled())), 0::bigint, 'the list filters by user');
select ok((select bool_and(user_id = pg_temp.other()) from public.mcp_recent_calls(pg_temp.other())), 'only that user''s calls come back');
select is((select array_agg(c order by c) from (select jsonb_object_keys(to_jsonb(r)) c from public.mcp_recent_calls(null, 1) r) k),
  array['call_id','client_id','client_name','created_at','direct_emails','error_code','finished_at','kind','linked_request_ids','outcome','request_id','tool','user_id','user_name'],
  'the trail exposes no arguments, results or idempotency keys');
select is((select tool from public.mcp_calls_for_requests(array['d1000000-0000-4000-8000-000000000001']::uuid[])), 'partner_portfolio_get',
  'an audit request id maps to its agent call');
select is((select tool from public.mcp_calls_for_requests(array['d1000000-0000-4000-8000-0000000000aa']::uuid[])), 'partner_portfolio_get',
  'a linked request id maps to its agent call');
select is((select count(*) from public.mcp_calls_for_requests(array[gen_random_uuid()])), 0::bigint, 'other request ids are not agent calls');
select is((select count(*) from public.mcp_calls_for_requests(null)), 0::bigint, 'no ids, no rows');

select is(public.mcp_revoke_grants(pg_temp.admin(), true, null, pg_temp.client2(), 'client removed', gen_random_uuid()), 0,
  'revoking a client nobody holds changes nothing');
select ok(public.mcp_revoke_grants(pg_temp.admin(), true, null, null, 'emergency', gen_random_uuid()) >= 3, 'an administrator revokes every grant');
select is((select count(*) from public.mcp_list_grants()), 0::bigint, 'no live grants remain');
select is(public.mcp_resolve_grant(pg_temp.admin(), pg_temp.client(), 30) ->> 'status', 'revoked', 'revoke all includes the administrator''s own grant');
select lives_ok($$select public.mcp_set_settings(pg_temp.admin(), true, false, gen_random_uuid())$$, 'an administrator switches agent access off');
select is(public.mcp_resolve_grant(pg_temp.partner(), pg_temp.client(), 30) ->> 'status', 'disabled', 'everything resolves as disabled when switched off');

select throws_ok($$select public.mcp_prune(30)$$, '22023', 'retention must be between 35 and 3650 days',
  'retention cannot cut into the monthly email budget window');
update private.mcp_tool_calls set created_at = now() - interval '91 days' where request_id = 'd1000000-0000-4000-8000-000000000001';
update private.mcp_confirmations set created_at = now() - interval '91 days', expires_at = now() - interval '90 days'
  where id = 'cf000000-0000-4000-8000-000000000001';
insert into mcp_t values ('prune', public.mcp_prune());
select is((select value from mcp_t where name = 'prune'), '{"tool_calls": 1, "confirmations": 1, "confirmation_failures": 0}'::jsonb,
  'pruning removes calls and confirmations older than 90 days');
select is((select count(*) from private.mcp_tool_calls where request_id = 'd1000000-0000-4000-8000-000000000001'), 0::bigint, 'the old call is gone');
select ok((select count(*) from public.audit_events where action = 'mcp_confirmation.consumed') >= 3, 'audit events outlive pruning');

select * from finish();
rollback;
