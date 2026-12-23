begin;
select no_plan();

-- Synthetic fixtures only.
insert into auth.users (id, email) values
  ('b0000000-0000-4000-8000-0000000000c1', 'mcp-consent@test.local'),
  ('b0000000-0000-4000-8000-0000000000c2', 'mcp-consent-other@test.local');

create function pg_temp.partner() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000c1'::uuid $$;
create function pg_temp.other() returns uuid language sql as $$ select 'b0000000-0000-4000-8000-0000000000c2'::uuid $$;
create function pg_temp.client() returns uuid language sql as $$ select 'c2000000-0000-4000-8000-000000000001'::uuid $$;
create function pg_temp.gone_client() returns uuid language sql as $$ select 'c2000000-0000-4000-8000-000000000002'::uuid $$;
create function pg_temp.look(p_id text, p_user uuid default 'b0000000-0000-4000-8000-0000000000c1') returns jsonb language sql as
  $$ select public.mcp_authorization_client(p_id, p_user) $$;

-- Privileges: the service role alone may ask.
select has_function('public', 'mcp_authorization_client', array['text', 'uuid'], 'the consent lookup exists');
select function_privs_are('public', 'mcp_authorization_client', array['text', 'uuid'], 'service_role', array['EXECUTE'], 'service role executes the consent lookup');
select function_privs_are('public', 'mcp_authorization_client', array['text', 'uuid'], 'anon', array[]::text[], 'anon cannot execute the consent lookup');
select function_privs_are('public', 'mcp_authorization_client', array['text', 'uuid'], 'authenticated', array[]::text[], 'authenticated cannot execute the consent lookup');
select is((select provolatile from pg_proc where oid = 'public.mcp_authorization_client(text,uuid)'::regprocedure), 's'::"char", 'the consent lookup cannot write');

-- Input: only ids that are safe in a path.
select throws_ok($$ select public.mcp_authorization_client(null, pg_temp.partner()) $$, '22023', 'authorization id is invalid', 'a missing id is refused');
select throws_ok($$ select public.mcp_authorization_client('short', pg_temp.partner()) $$, '22023', 'authorization id is invalid', 'a short id is refused');
select throws_ok($$ select public.mcp_authorization_client('abcdefghijklmnop/../admin', pg_temp.partner()) $$, '22023', 'authorization id is invalid', 'an id with path characters is refused');
select throws_ok($$ select public.mcp_authorization_client('abcdefghijklmnop'' or 1=1 --', pg_temp.partner()) $$, '22023', 'authorization id is invalid', 'an id with quote characters is refused');
select throws_ok($$ select public.mcp_authorization_client(repeat('a', 129), pg_temp.partner()) $$, '22023', 'authorization id is invalid', 'an overlong id is refused');
select throws_ok($$ select public.mcp_authorization_client('abcdefghijklmnopqrstuvwxyz234567', null) $$, '22023', 'authorization id is invalid', 'a missing user is refused');

-- Unknown ids: "not_found" where Supabase Auth's OAuth tables exist,
-- "unavailable" where they do not. Never an error.
select ok(
  pg_temp.look('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz') ->> 'status' in ('not_found', 'unavailable'),
  'an unknown request is not found (or the Auth tables are unavailable)');

-- The rest needs Supabase Auth's OAuth tables, which Auth itself creates.
-- Where this database has them and lets the test write fixtures, check each
-- state; otherwise skip.
create function pg_temp.fixtures() returns boolean language plpgsql as $$
begin
  if to_regclass('auth.oauth_authorizations') is null
     or to_regclass('auth.oauth_clients') is null
     or to_regclass('auth.oauth_consents') is null then
    return false;
  end if;
  begin
    execute $sql$
      insert into auth.oauth_clients (id, registration_type, redirect_uris, grant_types, client_name, client_type, token_endpoint_auth_method, deleted_at) values
        ('c2000000-0000-4000-8000-000000000001', 'dynamic', 'https://app.example.test/cb', 'authorization_code,refresh_token', 'Example App', 'public', 'none', null),
        ('c2000000-0000-4000-8000-000000000002', 'dynamic', 'https://gone.example.test/cb', 'authorization_code,refresh_token', 'Gone App', 'public', 'none', now())
    $sql$;
    execute $sql$
      insert into auth.oauth_authorizations (id, authorization_id, client_id, user_id, redirect_uri, scope, state, status, created_at, expires_at) values
        (gen_random_uuid(), 'pendingaaaaaaaaaaaaaaaaaaaaaaaaa', 'c2000000-0000-4000-8000-000000000001', null, 'https://app.example.test/cb', 'email', 'state-1', 'pending', now(), now() + interval '10 minutes'),
        (gen_random_uuid(), 'boundaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'c2000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-0000000000c2', 'https://app.example.test/cb', 'email', null, 'pending', now(), now() + interval '10 minutes'),
        (gen_random_uuid(), 'expiredaaaaaaaaaaaaaaaaaaaaaaaaa', 'c2000000-0000-4000-8000-000000000001', null, 'https://app.example.test/cb', 'email', null, 'pending', now() - interval '20 minutes', now() - interval '10 minutes'),
        (gen_random_uuid(), 'approvedaaaaaaaaaaaaaaaaaaaaaaaa', 'c2000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-0000000000c1', 'https://app.example.test/cb', 'email', null, 'approved', now(), now() + interval '10 minutes'),
        (gen_random_uuid(), 'deniedaaaaaaaaaaaaaaaaaaaaaaaaaa', 'c2000000-0000-4000-8000-000000000001', 'b0000000-0000-4000-8000-0000000000c1', 'https://app.example.test/cb', 'email', null, 'denied', now(), now() + interval '10 minutes'),
        (gen_random_uuid(), 'goneaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'c2000000-0000-4000-8000-000000000002', null, 'https://gone.example.test/cb', 'email', null, 'pending', now(), now() + interval '10 minutes')
    $sql$;
    return true;
  exception when others then
    -- A newer Auth schema, or a role that may not write there.
    return false;
  end;
end;
$$;
create temp table mcp_consent_fixtures as select pg_temp.fixtures() as ready;
create function pg_temp.ready() returns boolean language sql as $$ select ready from mcp_consent_fixtures $$;

select case when pg_temp.ready() then
  is(pg_temp.look('pendingaaaaaaaaaaaaaaaaaaaaaaaaa') - 'expires_at',
     jsonb_build_object(
       'status', 'pending',
       'client_id', pg_temp.client(),
       'client_name', 'Example App',
       'redirect_uri', 'https://app.example.test/cb',
       'resource', null,
       'scope', 'email',
       'state', 'state-1',
       'user_id', null,
       'consent_on_record', false),
     'a pending request names its app, redirect address and state')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  ok((pg_temp.look('pendingaaaaaaaaaaaaaaaaaaaaaaaaa') ->> 'expires_at')::timestamptz > now(), 'a pending request says when it runs out')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  is(pg_temp.look('boundaaaaaaaaaaaaaaaaaaaaaaaaaaa') ->> 'user_id', pg_temp.other()::text, 'a request tied to an account says which')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  is(pg_temp.look('expiredaaaaaaaaaaaaaaaaaaaaaaaaa'), '{"status":"expired"}'::jsonb, 'a request past its time is expired and says nothing else')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  is(pg_temp.look('approvedaaaaaaaaaaaaaaaaaaaaaaaa'), '{"status":"closed"}'::jsonb, 'an approved request is closed')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  is(pg_temp.look('deniedaaaaaaaaaaaaaaaaaaaaaaaaaa'), '{"status":"closed"}'::jsonb, 'a denied request is closed')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  is(pg_temp.look('goneaaaaaaaaaaaaaaaaaaaaaaaaaaaa'), '{"status":"not_found"}'::jsonb, 'a request from a deleted app is not found')
  else skip('Auth OAuth tables are not available here') end;

select case when pg_temp.ready() then
  is(pg_temp.look('zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz'), '{"status":"not_found"}'::jsonb, 'an unknown request is not found')
  else skip('Auth OAuth tables are not available here') end;

-- Reading changes nothing: this is what lets the page look before Auth acts.
select case when pg_temp.ready() then
  is((select count(*) from auth.oauth_authorizations
       where client_id = pg_temp.client() and status = 'pending' and authorization_code is null and approved_at is null),
     3::bigint, 'looking leaves every pending request pending, with no code issued')
  else skip('Auth OAuth tables are not available here') end;

-- Consent on record is per person and per app, and ends when revoked.
create function pg_temp.consent(p_user uuid, p_revoked boolean) returns boolean language plpgsql as $$
begin
  execute 'delete from auth.oauth_consents where client_id = $1' using pg_temp.client();
  execute 'insert into auth.oauth_consents (id, user_id, client_id, scopes, revoked_at) values (gen_random_uuid(), $1, $2, ''email'', $3)'
    using p_user, pg_temp.client(), case when p_revoked then now() end;
  return true;
exception when others then
  return false;
end;
$$;

-- The lookup reads with its statement's snapshot, so each consent is written
-- in a statement of its own, before the assertion that reads it.
create temp table mcp_consent_written (ok boolean);
create function pg_temp.written() returns boolean language sql as
  $$ select pg_temp.ready() and coalesce((select bool_and(ok) from mcp_consent_written), false) $$;

insert into mcp_consent_written select pg_temp.ready() and pg_temp.consent(pg_temp.partner(), false);
select case when pg_temp.written() then
  is((pg_temp.look('pendingaaaaaaaaaaaaaaaaaaaaaaaaa') ->> 'consent_on_record')::boolean, true, 'a remembered consent is reported for its own person')
  else skip('Auth OAuth consents cannot be written here') end;

insert into mcp_consent_written select pg_temp.ready() and pg_temp.consent(pg_temp.other(), false);
select case when pg_temp.written() then
  is((pg_temp.look('pendingaaaaaaaaaaaaaaaaaaaaaaaaa') ->> 'consent_on_record')::boolean, false, 'another person''s consent does not count')
  else skip('Auth OAuth consents cannot be written here') end;

insert into mcp_consent_written select pg_temp.ready() and pg_temp.consent(pg_temp.partner(), true);
select case when pg_temp.written() then
  is((pg_temp.look('pendingaaaaaaaaaaaaaaaaaaaaaaaaa') ->> 'consent_on_record')::boolean, false, 'a revoked consent does not count')
  else skip('Auth OAuth consents cannot be written here') end;

select * from finish();
rollback;
