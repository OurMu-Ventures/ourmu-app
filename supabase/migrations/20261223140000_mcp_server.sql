-- Apply before deploying the MCP server (agent access). The new tables and
-- functions are inert until an administrator switches agent access on, and the
-- OAuth token rules below change nothing for browser sessions, whose tokens
-- never carry a client_id claim.
begin;

-- ---------------------------------------------------------------------------
-- 1. OAuth client tokens are useless outside /api/mcp.
--
-- A token issued by the Supabase OAuth server is an ordinary `authenticated`
-- JWT that the Data API and Storage accept until it expires, whatever the
-- portal's own grant table says. It always carries a client_id claim, which a
-- browser session never does. This restrictive policy refuses such tokens on
-- every table browser roles can reach; the MCP server reads and writes with
-- the service role after its own checks.
--
-- Every new RLS table in public needs the same policy
-- (supabase/tests/mcp_server.test.sql fails without it):
--   create policy oauth_client_denied on public.<table> as restrictive for all to public
--     using ((select auth.jwt() ->> 'client_id') is null)
--     with check ((select auth.jwt() ->> 'client_id') is null);
-- ---------------------------------------------------------------------------
do $$
declare
  v_table regclass;
begin
  for v_table in
    select c.oid::regclass
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and c.relrowsecurity
      and (n.nspname = 'public' or (n.nspname = 'storage' and c.relname = 'objects'))
    order by n.nspname, c.relname
  loop
    execute format(
      'create policy oauth_client_denied on %s as restrictive for all to public '
      'using ((select auth.jwt() ->> ''client_id'') is null) '
      'with check ((select auth.jwt() ->> ''client_id'') is null)', v_table);
  end loop;
end
$$;

-- These tables allow browser reads and are written through server commands.
-- Supabase installations can grant additional privileges by default.
revoke insert, update, delete, truncate, references, trigger
  on public.deposit_slips, public.investment_accounts, public.investment_account_moves
  from public, anon, authenticated;

-- Defence in depth for the same hole: the helpers that browser roles may
-- execute answer false for an OAuth client token. Service-role calls carry no
-- client_id claim and behave as before.
create or replace function private.is_admin(check_user_id uuid default auth.uid()) returns boolean
language sql stable security definer set search_path = '' as $$
  select (auth.jwt() ->> 'client_id') is null and exists (
    select 1 from public.profiles p
    where p.id = check_user_id and p.role = 'admin' and p.access_status = 'active'
  );
$$;

create or replace function private.is_accepted_import_batch(check_batch_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select (auth.jwt() ->> 'client_id') is null and exists (
    select 1
    from public.import_batches batch
    where batch.id = check_batch_id
      and batch.status = 'accepted'
  );
$$;

create or replace function public.can_upload_deposit_slip(p_path text) returns boolean language sql security definer set search_path='' as $$
 select (auth.jwt() ->> 'client_id') is null
 and exists(select 1 from public.deposit_slips d join public.investments i on i.id=d.investment_id
 join public.profiles p on p.id=d.investor_id
 where d.path=p_path and d.investor_id=(select auth.uid()) and p.access_status='active'
 and i.status='reserved' and d.state='uploading' and d.created_at>now()-interval '15 minutes')
$$;

-- ---------------------------------------------------------------------------
-- 2. Private tables. Reached only through the public functions below.
-- ---------------------------------------------------------------------------

-- Kill switch: one row. Agent access ships switched off.
create table private.mcp_settings (
  id boolean primary key default true,
  enabled boolean not null default false,
  updated_by uuid references public.profiles(id) on delete restrict,
  updated_at timestamptz not null default now(),
  constraint mcp_settings_singleton check (id)
);
insert into private.mcp_settings (id) values (true);
alter table private.mcp_settings enable row level security;
revoke all on table private.mcp_settings from public, anon, authenticated, service_role;

-- One row per (user, OAuth client): the portal's own record that the user
-- approved this client. Checked on every MCP request, so revoking is immediate.
-- client_id and client_name are copies; there is no foreign key into auth.
create table private.mcp_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  client_id uuid not null,
  client_name text not null check (length(client_name) between 1 and 200),
  redirect_host text check (redirect_host is null or length(redirect_host) between 1 and 255),
  approved_at timestamptz not null default now(),
  sessions_from timestamptz not null default now(),
  mfa_verified_at timestamptz,
  revoked_at timestamptz,
  revoked_by uuid references public.profiles(id) on delete restrict,
  revoke_reason text check (revoke_reason is null or length(revoke_reason) <= 200),
  last_used_at timestamptz,
  refusals integer not null default 0 check (refusals >= 0),
  last_refused_at timestamptz,
  last_refusal_code text check (last_refusal_code is null or length(last_refusal_code) <= 80),
  created_at timestamptz not null default now(),
  constraint mcp_grants_user_client unique (user_id, client_id)
);
comment on column private.mcp_grants.client_name is 'Name the client registered with. Untrusted: show redirect_host first.';
comment on column private.mcp_grants.sessions_from is
  'Start of the current approval: the first approval, or the latest approval after a revocation. A token whose Supabase Auth session began before this is refused, so approving again never revives tokens issued before a revocation.';
comment on column private.mcp_grants.mfa_verified_at is
  'When the approving administrator passed a fresh two-factor challenge on the consent page. OAuth tokens are always aal1, so this is the only record of it.';
create index mcp_grants_client_idx on private.mcp_grants (client_id);
alter table private.mcp_grants enable row level security;
revoke all on table private.mcp_grants from public, anon, authenticated, service_role;

-- One row per tool call: the agent trail, the rate-limit ledger and the
-- idempotency record. request_id is the id the command passes to audit() and
-- to p_request_id, so audit events join to the call that caused them. Holds
-- no tool arguments, only a keyed hash of them.
create table private.mcp_tool_calls (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null unique,
  linked_request_ids uuid[] not null default '{}',
  user_id uuid not null references public.profiles(id) on delete cascade,
  client_id uuid not null,
  tool text not null check (tool ~ '^[a-z][a-z0-9_]{2,63}$'),
  kind text not null check (kind in ('read', 'write')),
  input_hash text check (input_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key text check (length(idempotency_key) between 1 and 200),
  direct_emails integer not null default 0 check (direct_emails between 0 and 50),
  outcome text not null default 'started' check (outcome in (
    'started', 'ok', 'error', 'confirmation_required', 'confirmation_rejected', 'replayed')),
  error_code text check (error_code is null or length(error_code) <= 80),
  retryable boolean not null default false,
  result_ref jsonb,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  constraint mcp_tool_calls_linked_ids check (cardinality(linked_request_ids) <= 20),
  constraint mcp_tool_calls_write_hash check (kind = 'read' or input_hash is not null),
  constraint mcp_tool_calls_read_fields check (kind = 'write' or (idempotency_key is null and direct_emails = 0))
);
comment on column private.mcp_tool_calls.linked_request_ids is
  'Other request ids this call passed to RPCs (for example a deposit allocation id taken from its preview).';
comment on column private.mcp_tool_calls.direct_emails is
  'Emails this call may send directly (outside the job queue). Reserved at the start, lowered to the real count at the end.';
comment on column private.mcp_tool_calls.result_ref is
  'Safe result kept for idempotent replay. Never codes, links, tokens or tool arguments.';
create index mcp_tool_calls_user_recent_idx on private.mcp_tool_calls (user_id, created_at desc);
create index mcp_tool_calls_created_idx on private.mcp_tool_calls (created_at desc);
create index mcp_tool_calls_email_idx on private.mcp_tool_calls (created_at) where direct_emails > 0;
create index mcp_tool_calls_idempotency_idx on private.mcp_tool_calls (user_id, tool, idempotency_key, created_at desc)
  where idempotency_key is not null;
create index mcp_tool_calls_failure_idx on private.mcp_tool_calls (user_id, tool, input_hash, finished_at desc)
  where outcome = 'error';
create index mcp_tool_calls_linked_idx on private.mcp_tool_calls using gin (linked_request_ids)
  where linked_request_ids <> '{}';
alter table private.mcp_tool_calls enable row level security;
revoke all on table private.mcp_tool_calls from public, anon, authenticated, service_role;

-- Pending per-action codes for critical tools. The code itself is never
-- stored: code_hash is a keyed fingerprint computed by the application.
create table private.mcp_confirmations (
  id uuid primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  client_id uuid not null,
  tool text not null check (tool ~ '^[a-z][a-z0-9_]{2,63}$'),
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  summary text not null check (length(summary) between 1 and 4000),
  method text not null default 'email_code' check (method = 'email_code'),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  attempts integer not null default 0 check (attempts >= 0),
  email_counted boolean not null default true,
  created_request_id uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_request_id uuid,
  invalidated_at timestamptz,
  invalidated_reason text check (invalidated_reason is null or invalidated_reason in (
    'superseded', 'expired', 'exhausted', 'email_failed', 'grant_revoked')),
  constraint mcp_confirmations_expiry check (expires_at > created_at),
  constraint mcp_confirmations_used check ((used_at is null) = (used_request_id is null)),
  constraint mcp_confirmations_invalidated check ((invalidated_at is null) = (invalidated_reason is null))
);
comment on column private.mcp_confirmations.input_hash is
  'Keyed hash of the tool arguments, tool name, user id and the state revision the summary was built from.';
comment on column private.mcp_confirmations.email_counted is
  'False when the code email could not be sent, so it does not use the code email budget.';
-- One live pending confirmation per user and tool.
create unique index mcp_confirmations_one_pending on private.mcp_confirmations (user_id, tool)
  where used_at is null and invalidated_at is null;
create index mcp_confirmations_user_recent_idx on private.mcp_confirmations (user_id, created_at desc);
create index mcp_confirmations_email_idx on private.mcp_confirmations (created_at) where email_counted;
alter table private.mcp_confirmations enable row level security;
revoke all on table private.mcp_confirmations from public, anon, authenticated, service_role;

-- Wrong codes, across all of a user's confirmations.
create table private.mcp_confirmation_failures (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  confirmation_id uuid not null,
  failed_at timestamptz not null default now()
);
create index mcp_confirmation_failures_user_recent_idx on private.mcp_confirmation_failures (user_id, failed_at desc);
alter table private.mcp_confirmation_failures enable row level security;
revoke all on table private.mcp_confirmation_failures from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 3. Private helpers.
-- ---------------------------------------------------------------------------

-- Limits are constants in src/lib/mcp/limits.ts, passed in on every call so
-- they can be tuned without a migration. A missing or malformed limit refuses
-- the call instead of running unlimited.
create function private.mcp_limit(p_limits jsonb, p_key text) returns integer
language plpgsql immutable security invoker set search_path = '' as $$
declare
  v_value text := p_limits ->> p_key;
begin
  if v_value is null or v_value !~ '^[0-9]{1,9}$' or v_value::integer < 1 then
    raise exception using errcode = '22023', message = 'agent limits are invalid';
  end if;
  return v_value::integer;
end;
$$;

-- Seconds until the wrong-code lock ends for this user, or NULL when critical
-- tools are not locked. The lock is rolling: it ends when enough failures have
-- left the hour and day windows.
create function private.mcp_confirmation_lock_seconds(
  p_user_id uuid, p_now timestamptz, p_per_hour integer, p_per_day integer
) returns integer
language plpgsql stable security invoker set search_path = '' as $$
declare
  v_hour_at timestamptz;
  v_day_at timestamptz;
  v_until timestamptz;
begin
  -- The p_per_hour-th newest failure in the last hour, if there are that many.
  select f.failed_at into v_hour_at from private.mcp_confirmation_failures f
    where f.user_id = p_user_id and f.failed_at > p_now - interval '1 hour'
    order by f.failed_at desc offset p_per_hour - 1 limit 1;
  select f.failed_at into v_day_at from private.mcp_confirmation_failures f
    where f.user_id = p_user_id and f.failed_at > p_now - interval '24 hours'
    order by f.failed_at desc offset p_per_day - 1 limit 1;
  v_until := greatest(v_hour_at + interval '1 hour', v_day_at + interval '24 hours');
  if v_until is null then return null; end if;
  return greatest(1, ceil(extract(epoch from v_until - p_now))::integer);
end;
$$;

-- Count a refused call on the grant, so the admin panel shows who is hitting
-- limits without one row per refused call.
create function private.mcp_refuse(
  p_user_id uuid, p_client_id uuid, p_now timestamptz, p_code text, p_retry_after integer
) returns jsonb
language plpgsql volatile security invoker set search_path = '' as $$
begin
  update private.mcp_grants
    set refusals = refusals + 1, last_refused_at = p_now, last_refusal_code = p_code
    where user_id = p_user_id and client_id = p_client_id;
  return jsonb_build_object('status', 'refused', 'code', p_code,
    'retry_after_seconds', case when p_retry_after is null then null else greatest(1, p_retry_after) end);
end;
$$;

-- Supabase Auth keeps one session per token family of an OAuth client
-- (auth.sessions.oauth_client_id); its refresh tokens hang off that row. The
-- Auth tables belong to Supabase Auth, so they are reached dynamically, as in
-- mcp_authorization_client: these functions can be created and linted on a
-- database that does not have the OAuth columns.

-- End every session Supabase Auth holds for this user and OAuth client, with
-- their refresh tokens. Returns how many ended, or NULL when the Auth tables
-- could not be changed (the caller records that; sessions_from on the grant
-- still refuses those sessions here).
create function private.mcp_end_client_sessions(p_user_id uuid, p_client_id uuid) returns integer
language plpgsql volatile security invoker set search_path = '' as $$
declare
  v_count integer;
begin
  begin
    execute 'delete from auth.sessions s where s.user_id = $1 and s.oauth_client_id = $2'
      using p_user_id, p_client_id;
    get diagnostics v_count = row_count;
  exception
    when undefined_table or undefined_column or undefined_object
      or invalid_schema_name or insufficient_privilege then
      return null;
  end;
  return v_count;
end;
$$;

-- When the Supabase Auth session of an agent's token began, or NULL when Auth
-- holds no such session for this user and OAuth client. Raises 55000 when the
-- Auth tables cannot be read: the caller must refuse, not guess.
create function private.mcp_client_session_started_at(
  p_session_id uuid, p_user_id uuid, p_client_id uuid
) returns timestamptz
language plpgsql stable security invoker set search_path = '' as $$
declare
  v_started_at timestamptz;
begin
  begin
    execute 'select s.created_at from auth.sessions s '
      'where s.id = $1 and s.user_id = $2 and s.oauth_client_id = $3'
      into v_started_at using p_session_id, p_user_id, p_client_id;
  exception
    when undefined_table or undefined_column or undefined_object
      or invalid_schema_name or insufficient_privilege then
      raise exception using errcode = '55000', message = 'agent sessions cannot be read';
  end;
  return v_started_at;
end;
$$;

revoke all on function private.mcp_limit(jsonb, text),
  private.mcp_confirmation_lock_seconds(uuid, timestamptz, integer, integer),
  private.mcp_refuse(uuid, uuid, timestamptz, text, integer),
  private.mcp_end_client_sessions(uuid, uuid),
  private.mcp_client_session_started_at(uuid, uuid, uuid) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- 4. Settings (kill switch).
-- ---------------------------------------------------------------------------
create function public.mcp_get_settings() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object('enabled', s.enabled, 'updated_at', s.updated_at, 'updated_by', s.updated_by)
      from private.mcp_settings s where s.id),
    jsonb_build_object('enabled', false, 'updated_at', null, 'updated_by', null));
$$;

create function public.mcp_set_settings(
  p_admin_id uuid, p_admin_aal2 boolean, p_enabled boolean, p_request_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_previous boolean;
begin
  if private.is_admin(p_admin_id) is distinct from true or p_admin_aal2 is distinct from true then
    raise exception using errcode = '42501', message = 'active administrator AAL2 required';
  end if;
  if p_enabled is null or p_request_id is null then
    raise exception using errcode = '22023', message = 'settings input is incomplete';
  end if;
  insert into private.mcp_settings (id) values (true) on conflict (id) do nothing;
  select s.enabled into v_previous from private.mcp_settings s where s.id for update;
  update private.mcp_settings set enabled = p_enabled, updated_by = p_admin_id, updated_at = now() where id;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
  values (p_admin_id, 'mcp.settings_updated', 'mcp_settings', null, p_request_id,
    jsonb_build_object('enabled', p_enabled, 'previous_enabled', v_previous));
  return public.mcp_get_settings();
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. Grants.
-- ---------------------------------------------------------------------------

-- Profile and grant for one (user, client) in one read. Used on every MCP
-- request and by the consent page. Never raises for a missing row: `status`
-- says what is wrong, in this order: disabled, no_profile, inactive,
-- no_grant, revoked, session_ended, ok.
--
-- p_session_id is the token's session_id claim; the MCP endpoint always sends
-- it, the consent page (which has no agent token) leaves it NULL. With it, a
-- live grant resolves as `session_ended` unless Supabase Auth still holds
-- that session for this user and client and the session began at or after the
-- grant's sessions_from. So a token issued before a revocation stays refused
-- after the person approves the app again, even if its session could not be
-- deleted when the grant was revoked.
create function public.mcp_resolve_grant(
  p_user_id uuid, p_client_id uuid, p_admin_grant_max_age_days integer, p_session_id uuid default null
) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_enabled boolean;
  v_profile public.profiles%rowtype;
  v_grant private.mcp_grants%rowtype;
  v_has_profile boolean;
  v_has_grant boolean;
  v_session_ok boolean := true;
  v_session_started_at timestamptz;
begin
  if p_user_id is null or p_client_id is null
    or p_admin_grant_max_age_days is null or p_admin_grant_max_age_days not between 1 and 3650 then
    raise exception using errcode = '22023', message = 'grant lookup input is invalid';
  end if;
  select coalesce((select s.enabled from private.mcp_settings s where s.id), false) into v_enabled;
  select * into v_profile from public.profiles p where p.id = p_user_id;
  v_has_profile := found;
  select * into v_grant from private.mcp_grants g where g.user_id = p_user_id and g.client_id = p_client_id;
  v_has_grant := found;
  if p_session_id is not null and v_enabled and v_has_profile and v_profile.access_status = 'active'
    and v_has_grant and v_grant.revoked_at is null then
    v_session_started_at := private.mcp_client_session_started_at(p_session_id, p_user_id, p_client_id);
    v_session_ok := coalesce(v_session_started_at >= v_grant.sessions_from, false);
  end if;
  return jsonb_build_object(
    'status', case
      when not v_enabled then 'disabled'
      when not v_has_profile then 'no_profile'
      when v_profile.access_status <> 'active' then 'inactive'
      when not v_has_grant then 'no_grant'
      when v_grant.revoked_at is not null then 'revoked'
      when not v_session_ok then 'session_ended'
      else 'ok' end,
    'enabled', v_enabled,
    'profile', case when v_has_profile then jsonb_build_object(
      'id', v_profile.id, 'role', v_profile.role, 'access_status', v_profile.access_status,
      'legal_name', v_profile.legal_name, 'email', v_profile.email, 'phone', v_profile.phone,
      'date_of_birth', v_profile.date_of_birth, 'address', v_profile.address,
      'district', v_profile.district, 'country', v_profile.country, 'kyc_status', v_profile.kyc_status,
      'is_test', v_profile.is_test, 'investment_limit_ugx', v_profile.investment_limit_ugx,
      'onboarding_completed_at', v_profile.onboarding_completed_at) end,
    'grant', case when v_has_grant then jsonb_build_object(
      'id', v_grant.id, 'client_id', v_grant.client_id, 'client_name', v_grant.client_name,
      'redirect_host', v_grant.redirect_host, 'approved_at', v_grant.approved_at,
      'mfa_verified_at', v_grant.mfa_verified_at, 'revoked_at', v_grant.revoked_at,
      'last_used_at', v_grant.last_used_at,
      'mfa_fresh', coalesce(v_grant.revoked_at is null
        and v_grant.mfa_verified_at > now() - make_interval(days => p_admin_grant_max_age_days), false)) end);
end;
$$;

-- Record that the user approved this client. Called by the consent action only
-- after Supabase has approved the authorization, and before the app receives
-- its code, so the session of this approval always begins after it. Approving
-- again clears an earlier revocation and moves sessions_from to now: sessions
-- from before the revocation stay refused. Approving a grant that is still
-- live (a new redirect address, a fresh two-factor check) keeps sessions_from.
-- An administrator's approval must come with a fresh two-factor challenge.
create function public.mcp_upsert_grant(
  p_user_id uuid, p_client_id uuid, p_client_name text, p_redirect_host text,
  p_mfa_verified boolean, p_request_id uuid
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_profile public.profiles%rowtype;
  v_name text := left(btrim(regexp_replace(coalesce(p_client_name, ''), '[[:cntrl:]]', '', 'g')), 200);
  v_host text := nullif(lower(btrim(coalesce(p_redirect_host, ''))), '');
  v_mfa boolean := coalesce(p_mfa_verified, false);
  v_grant private.mcp_grants%rowtype;
begin
  if p_user_id is null or p_client_id is null or p_request_id is null then
    raise exception using errcode = '22023', message = 'grant input is incomplete';
  end if;
  if v_host is not null and (length(v_host) > 255 or v_host ~ '[[:space:][:cntrl:]/]') then
    raise exception using errcode = '22023', message = 'redirect host is invalid';
  end if;
  if not coalesce((select s.enabled from private.mcp_settings s where s.id), false) then
    raise exception using errcode = '55000', message = 'agent access is switched off';
  end if;
  select * into v_profile from public.profiles p where p.id = p_user_id for share;
  if not found or v_profile.access_status <> 'active' then
    raise exception using errcode = '42501', message = 'active account required';
  end if;
  if v_profile.role = 'admin' and not v_mfa then
    raise exception using errcode = '42501',
      message = 'two-factor authentication is required to approve agent access';
  end if;
  if v_name = '' then v_name := 'Unnamed app'; end if;
  insert into private.mcp_grants as g (user_id, client_id, client_name, redirect_host, approved_at, sessions_from, mfa_verified_at)
  values (p_user_id, p_client_id, v_name, v_host, now(), now(), case when v_mfa then now() end)
  on conflict (user_id, client_id) do update
    set client_name = excluded.client_name, redirect_host = excluded.redirect_host,
      approved_at = excluded.approved_at, mfa_verified_at = excluded.mfa_verified_at,
      sessions_from = case when g.revoked_at is null then g.sessions_from else excluded.sessions_from end,
      revoked_at = null, revoked_by = null, revoke_reason = null
  returning * into v_grant;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
  values (p_user_id, 'mcp_grant.approved', 'mcp_grant', v_grant.id, p_request_id,
    jsonb_build_object('client_id', p_client_id, 'client_name', v_name, 'redirect_host', v_host,
      'mfa_verified', v_mfa));
  return jsonb_build_object('id', v_grant.id, 'client_id', v_grant.client_id,
    'client_name', v_grant.client_name, 'redirect_host', v_grant.redirect_host,
    'approved_at', v_grant.approved_at, 'mfa_verified_at', v_grant.mfa_verified_at);
end;
$$;

-- Revoke live grants. A user may revoke their own (p_user_id = p_actor_id);
-- anything else needs an active administrator with two-factor. NULL p_user_id
-- means every user, NULL p_client_id every client, so (NULL, NULL) is
-- "revoke all". Pending confirmations of the revoked grants die with them, and
-- so do the app's sessions at Supabase Auth (with their refresh tokens), so a
-- token issued before the revocation cannot be refreshed or used again.
-- Returns how many grants were revoked.
create function public.mcp_revoke_grants(
  p_actor_id uuid, p_admin_aal2 boolean, p_user_id uuid, p_client_id uuid,
  p_reason text, p_request_id uuid
) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := coalesce(nullif(left(btrim(coalesce(p_reason, '')), 200), ''), 'revoked');
  v_grant record;
  v_count integer := 0;
  v_sessions integer;
begin
  if p_actor_id is null or p_request_id is null then
    raise exception using errcode = '22023', message = 'revocation input is incomplete';
  end if;
  if p_user_id is distinct from p_actor_id
    and (private.is_admin(p_actor_id) is distinct from true or p_admin_aal2 is distinct from true) then
    raise exception using errcode = '42501', message = 'active administrator AAL2 required';
  end if;
  for v_grant in
    update private.mcp_grants g
      set revoked_at = now(), revoked_by = p_actor_id, revoke_reason = v_reason
      where g.revoked_at is null
        and (p_user_id is null or g.user_id = p_user_id)
        and (p_client_id is null or g.client_id = p_client_id)
      returning g.id, g.user_id, g.client_id
  loop
    v_count := v_count + 1;
    update private.mcp_confirmations c
      set invalidated_at = now(), invalidated_reason = 'grant_revoked'
      where c.user_id = v_grant.user_id and c.client_id = v_grant.client_id
        and c.used_at is null and c.invalidated_at is null;
    v_sessions := private.mcp_end_client_sessions(v_grant.user_id, v_grant.client_id);
    insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
    values (p_actor_id, 'mcp_grant.revoked', 'mcp_grant', v_grant.id, p_request_id,
      jsonb_build_object('user_id', v_grant.user_id, 'client_id', v_grant.client_id, 'reason', v_reason,
        'by_owner', v_grant.user_id = p_actor_id, 'sessions_ended', v_sessions));
  end loop;
  return v_count;
end;
$$;

-- Grants with recent use, for Profile -> Connected agents (p_user_id set) and
-- Admin -> Settings -> Agent access (p_user_id NULL). At most 500 rows.
create function public.mcp_list_grants(
  p_user_id uuid default null, p_include_revoked boolean default false
) returns table (
  grant_id uuid,
  user_id uuid,
  user_name text,
  user_role text,
  client_id uuid,
  client_name text,
  redirect_host text,
  approved_at timestamptz,
  mfa_verified_at timestamptz,
  revoked_at timestamptz,
  revoke_reason text,
  last_used_at timestamptz,
  calls_last_hour integer,
  writes_last_hour integer,
  refusals integer,
  last_refused_at timestamptz,
  last_refusal_code text
)
language sql stable security definer set search_path = '' as $$
  select g.id, g.user_id, p.legal_name, p.role::text, g.client_id, g.client_name, g.redirect_host,
    g.approved_at, g.mfa_verified_at, g.revoked_at, g.revoke_reason, g.last_used_at,
    (select count(*)::integer from private.mcp_tool_calls t
      where t.user_id = g.user_id and t.client_id = g.client_id
        and t.created_at > clock_timestamp() - interval '1 hour'),
    (select count(*)::integer from private.mcp_tool_calls t
      where t.user_id = g.user_id and t.client_id = g.client_id and t.kind = 'write'
        and t.outcome <> 'replayed' and t.created_at > clock_timestamp() - interval '1 hour'),
    g.refusals, g.last_refused_at, g.last_refusal_code
  from private.mcp_grants g
  join public.profiles p on p.id = g.user_id
  where (p_user_id is null or g.user_id = p_user_id)
    and (coalesce(p_include_revoked, false) or g.revoked_at is null)
  order by (g.revoked_at is not null), g.approved_at desc, g.id
  limit 500;
$$;

-- ---------------------------------------------------------------------------
-- 6. Tool calls: every limit in one atomic step.
--
-- p_limits keys (all positive integers): calls_per_hour, writes_per_hour,
-- failure_threshold, failure_window_seconds, idempotency_window_seconds,
-- in_progress_seconds, direct_emails_per_user_per_day, direct_emails_per_day,
-- direct_emails_per_month.
--
-- Returns one of:
--   {"status":"started","call_id":…}
--   {"status":"replay","call_id":…,"original":{…}}   the first outcome of the
--     same (user, tool, idempotency key); the tool must not act again
--   {"status":"refused","code":…,"retry_after_seconds":…|null}
-- Refused calls leave no row (a runaway loop cannot fill the table); they are
-- counted on the grant. Only malformed arguments raise.
--
-- A step-1 call of a critical tool (one that will answer
-- confirmation_required) passes p_idempotency_key NULL.
-- ---------------------------------------------------------------------------
create function public.mcp_begin_tool_call(
  p_request_id uuid,
  p_user_id uuid,
  p_client_id uuid,
  p_tool text,
  p_kind text,
  p_input_hash text,
  p_idempotency_key text,
  p_direct_emails integer,
  p_limits jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c_calls constant integer := private.mcp_limit(p_limits, 'calls_per_hour');
  c_writes constant integer := private.mcp_limit(p_limits, 'writes_per_hour');
  c_failures constant integer := private.mcp_limit(p_limits, 'failure_threshold');
  c_failure_window constant integer := private.mcp_limit(p_limits, 'failure_window_seconds');
  c_idempotency_window constant integer := private.mcp_limit(p_limits, 'idempotency_window_seconds');
  c_in_progress constant integer := private.mcp_limit(p_limits, 'in_progress_seconds');
  c_email_user_day constant integer := private.mcp_limit(p_limits, 'direct_emails_per_user_per_day');
  c_email_day constant integer := private.mcp_limit(p_limits, 'direct_emails_per_day');
  c_email_month constant integer := private.mcp_limit(p_limits, 'direct_emails_per_month');
  v_emails integer := coalesce(p_direct_emails, 0);
  v_now timestamptz;
  v_day_start timestamptz;
  v_until_tomorrow integer;
  v_count integer;
  v_oldest timestamptz;
  v_latest timestamptz;
  v_prior private.mcp_tool_calls%rowtype;
  v_call_id uuid := gen_random_uuid();
  v_user_today integer;
  v_all_today integer;
  v_all_month integer;
begin
  if p_request_id is null or p_user_id is null or p_client_id is null
    or p_tool is null or p_tool !~ '^[a-z][a-z0-9_]{2,63}$'
    or p_kind is null or p_kind not in ('read', 'write')
    or (p_input_hash is not null and p_input_hash !~ '^[0-9a-f]{64}$')
    or (p_kind = 'write' and p_input_hash is null)
    or (p_idempotency_key is not null and (p_kind <> 'write' or length(p_idempotency_key) not between 1 and 200))
    or v_emails not between 0 and 50 or (p_kind = 'read' and v_emails <> 0) then
    raise exception using errcode = '22023', message = 'tool call input is invalid';
  end if;

  -- One call at a time per user, so counts and the insert are one step.
  perform pg_advisory_xact_lock(hashtextextended('ourmu.mcp_user:' || p_user_id::text, 0));
  v_now := clock_timestamp();

  if not coalesce((select s.enabled from private.mcp_settings s where s.id), false) then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'agent_access_off', null);
  end if;
  if not exists (
    select 1 from private.mcp_grants g join public.profiles p on p.id = g.user_id
    where g.user_id = p_user_id and g.client_id = p_client_id and g.revoked_at is null
      and p.access_status = 'active') then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'grant_missing', null);
  end if;

  -- 1. All calls per rolling hour (reads, writes and replays).
  select count(*)::integer, min(t.created_at) into v_count, v_oldest
    from private.mcp_tool_calls t
    where t.user_id = p_user_id and t.created_at > v_now - interval '1 hour';
  if v_count >= c_calls then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'rate_limited_calls',
      ceil(extract(epoch from v_oldest + interval '1 hour' - v_now))::integer);
  end if;

  if p_kind = 'write' then
    -- 2. Idempotency: the same key for the same tool returns the first outcome.
    if p_idempotency_key is not null then
      select * into v_prior from private.mcp_tool_calls t
        where t.user_id = p_user_id and t.tool = p_tool and t.idempotency_key = p_idempotency_key
          and t.outcome in ('started', 'ok', 'error')
          and t.created_at > v_now - make_interval(secs => c_idempotency_window)
        order by t.created_at desc, t.id desc limit 1;
      if found then
        if v_prior.input_hash is distinct from p_input_hash then
          return private.mcp_refuse(p_user_id, p_client_id, v_now, 'idempotency_conflict', null);
        end if;
        if v_prior.outcome = 'started' then
          -- Still running, or it ended without recording an outcome and may
          -- have acted: never run it a second time under the same key.
          if v_prior.created_at > v_now - make_interval(secs => c_in_progress) then
            return private.mcp_refuse(p_user_id, p_client_id, v_now, 'idempotency_in_progress',
              ceil(extract(epoch from v_prior.created_at + make_interval(secs => c_in_progress) - v_now))::integer);
          end if;
          return private.mcp_refuse(p_user_id, p_client_id, v_now, 'idempotency_unknown', null);
        end if;
        if v_prior.outcome = 'ok' or not v_prior.retryable then
          insert into private.mcp_tool_calls (id, request_id, user_id, client_id, tool, kind, input_hash,
            outcome, created_at, finished_at)
          values (v_call_id, p_request_id, p_user_id, p_client_id, p_tool, p_kind, p_input_hash,
            'replayed', v_now, v_now);
          update private.mcp_grants set last_used_at = v_now
            where user_id = p_user_id and client_id = p_client_id;
          return jsonb_build_object('status', 'replay', 'call_id', v_call_id,
            'original', jsonb_build_object('call_id', v_prior.id, 'request_id', v_prior.request_id,
              'outcome', v_prior.outcome, 'error_code', v_prior.error_code,
              'result_ref', v_prior.result_ref, 'finished_at', v_prior.finished_at));
        end if;
        -- The first attempt failed in a retryable way: run it again.
      end if;
    end if;

    -- 3. Writes per rolling hour (step-1 calls of critical tools included).
    select count(*)::integer, min(t.created_at) into v_count, v_oldest
      from private.mcp_tool_calls t
      where t.user_id = p_user_id and t.kind = 'write' and t.outcome <> 'replayed'
        and t.created_at > v_now - interval '1 hour';
    if v_count >= c_writes then
      return private.mcp_refuse(p_user_id, p_client_id, v_now, 'rate_limited_writes',
        ceil(extract(epoch from v_oldest + interval '1 hour' - v_now))::integer);
    end if;

    -- 4. The same write failing over and over: stop and ask the human.
    select count(*)::integer, max(t.finished_at) into v_count, v_latest
      from private.mcp_tool_calls t
      where t.user_id = p_user_id and t.tool = p_tool and t.input_hash = p_input_hash
        and t.outcome = 'error'
        and t.finished_at > v_now - make_interval(secs => c_failure_window);
    if v_count >= c_failures then
      return private.mcp_refuse(p_user_id, p_client_id, v_now, 'repeated_failure',
        ceil(extract(epoch from v_latest + make_interval(secs => c_failure_window) - v_now))::integer);
    end if;

    -- 5. Direct emails: counted in emails, per UTC day and rolling 31 days,
    --    like the queue budget they share the provider allowance with.
    if v_emails > 0 then
      perform pg_advisory_xact_lock(87005, 4);
      v_now := clock_timestamp();
      v_day_start := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
      v_until_tomorrow := ceil(extract(epoch from v_day_start + interval '1 day' - v_now))::integer + 60;
      select coalesce(sum(t.direct_emails) filter (where t.user_id = p_user_id and t.created_at >= v_day_start), 0)::integer,
          coalesce(sum(t.direct_emails) filter (where t.created_at >= v_day_start), 0)::integer,
          coalesce(sum(t.direct_emails), 0)::integer
        into v_user_today, v_all_today, v_all_month
        from private.mcp_tool_calls t
        where t.direct_emails > 0 and t.created_at > v_now - interval '31 days';
      if v_user_today + v_emails > c_email_user_day then
        return private.mcp_refuse(p_user_id, p_client_id, v_now, 'email_budget_user_day', v_until_tomorrow);
      end if;
      if v_all_today + v_emails > c_email_day then
        return private.mcp_refuse(p_user_id, p_client_id, v_now, 'email_budget_day', v_until_tomorrow);
      end if;
      if v_all_month + v_emails > c_email_month then
        return private.mcp_refuse(p_user_id, p_client_id, v_now, 'email_budget_month', 86400);
      end if;
    end if;
  end if;

  insert into private.mcp_tool_calls (id, request_id, user_id, client_id, tool, kind, input_hash,
    idempotency_key, direct_emails, created_at)
  values (v_call_id, p_request_id, p_user_id, p_client_id, p_tool, p_kind, p_input_hash,
    p_idempotency_key, v_emails, v_now);
  update private.mcp_grants set last_used_at = v_now
    where user_id = p_user_id and client_id = p_client_id;
  return jsonb_build_object('status', 'started', 'call_id', v_call_id);
end;
$$;

-- Record how a started call ended. Returns false when the call was not found
-- in the started state (finishing is once only). p_outcome is one of ok,
-- error, confirmation_required, confirmation_rejected. The last two never
-- keep an idempotency key or a result, so they are never replayed.
-- p_emails_sent lowers the reserved direct emails to what was really sent.
create function public.mcp_finish_tool_call(
  p_call_id uuid,
  p_user_id uuid,
  p_outcome text,
  p_error_code text default null,
  p_retryable boolean default false,
  p_result_ref jsonb default null,
  p_emails_sent integer default null,
  p_linked_request_ids uuid[] default null
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_final boolean;
begin
  if p_call_id is null or p_user_id is null
    or p_outcome is null or p_outcome not in ('ok', 'error', 'confirmation_required', 'confirmation_rejected')
    or (p_emails_sent is not null and p_emails_sent < 0)
    or coalesce(cardinality(p_linked_request_ids), 0) > 20 then
    raise exception using errcode = '22023', message = 'tool call outcome is invalid';
  end if;
  v_final := p_outcome in ('ok', 'error');
  update private.mcp_tool_calls t set
    outcome = p_outcome,
    error_code = case when p_outcome = 'ok' then null else left(nullif(btrim(coalesce(p_error_code, '')), ''), 80) end,
    retryable = (p_outcome = 'error' and coalesce(p_retryable, false)),
    result_ref = case
      when not v_final or p_result_ref is null then null
      when octet_length(p_result_ref::text) > 32768 then jsonb_build_object('omitted', 'too_large')
      else p_result_ref end,
    idempotency_key = case when v_final then t.idempotency_key end,
    direct_emails = case when p_emails_sent is null then t.direct_emails else least(t.direct_emails, p_emails_sent) end,
    linked_request_ids = coalesce(p_linked_request_ids, '{}'),
    finished_at = clock_timestamp()
  where t.id = p_call_id and t.user_id = p_user_id and t.outcome = 'started';
  return found;
end;
$$;

-- Recent calls for the admin "Agent access" panel (p_user_id NULL) or one
-- user. No arguments, results or idempotency keys leave the database here.
create function public.mcp_recent_calls(
  p_user_id uuid default null, p_limit integer default 50, p_before timestamptz default null
) returns table (
  call_id uuid,
  request_id uuid,
  linked_request_ids uuid[],
  user_id uuid,
  user_name text,
  client_id uuid,
  client_name text,
  tool text,
  kind text,
  outcome text,
  error_code text,
  direct_emails integer,
  created_at timestamptz,
  finished_at timestamptz
)
language sql stable security definer set search_path = '' as $$
  select t.id, t.request_id, t.linked_request_ids, t.user_id, p.legal_name, t.client_id, g.client_name,
    t.tool, t.kind, t.outcome, t.error_code, t.direct_emails, t.created_at, t.finished_at
  from private.mcp_tool_calls t
  join public.profiles p on p.id = t.user_id
  left join private.mcp_grants g on g.user_id = t.user_id and g.client_id = t.client_id
  where (p_user_id is null or t.user_id = p_user_id)
    and (p_before is null or t.created_at < p_before)
  order by t.created_at desc, t.id desc
  limit greatest(1, least(coalesce(p_limit, 50), 200));
$$;

-- Which of these audit request ids came from an agent. The audit page marks
-- those rows. Matches a call's own request id and its linked ids.
create function public.mcp_calls_for_requests(p_request_ids uuid[])
returns table (
  request_id uuid,
  call_id uuid,
  user_id uuid,
  client_id uuid,
  client_name text,
  tool text,
  created_at timestamptz
)
language sql stable security definer set search_path = '' as $$
  select r.request_id, t.id, t.user_id, t.client_id, g.client_name, t.tool, t.created_at
  from (select distinct u.request_id
        from unnest((coalesce(p_request_ids, '{}'::uuid[]))[1:1000]) as u(request_id)
        where u.request_id is not null) r
  join private.mcp_tool_calls t
    on t.request_id = r.request_id
      or (t.linked_request_ids <> '{}' and t.linked_request_ids @> array[r.request_id])
  left join private.mcp_grants g on g.user_id = t.user_id and g.client_id = t.client_id
  order by t.created_at desc, t.id desc;
$$;

-- ---------------------------------------------------------------------------
-- 7. Per-action codes for critical tools.
--
-- p_limits keys (all positive integers): confirmation_ttl_seconds,
-- confirmation_max_attempts, code_failures_per_hour, code_failures_per_day,
-- code_emails_per_user_per_day, code_emails_per_day, code_emails_per_month.
-- ---------------------------------------------------------------------------

-- Step 1 of a critical tool. One live pending confirmation per user and tool:
-- the same input hash returns the pending one (status reused: send no email);
-- a different hash replaces it. A new confirmation uses the code email budget.
-- Returns {"status":"created"|"reused","confirmation_id":…,"expires_at":…,
-- "method":"email_code"} or {"status":"refused","code":…,"retry_after_seconds":…}.
create function public.mcp_create_confirmation(
  p_confirmation_id uuid,
  p_user_id uuid,
  p_client_id uuid,
  p_tool text,
  p_input_hash text,
  p_summary text,
  p_code_hash text,
  p_request_id uuid,
  p_limits jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c_ttl constant integer := private.mcp_limit(p_limits, 'confirmation_ttl_seconds');
  c_attempts constant integer := private.mcp_limit(p_limits, 'confirmation_max_attempts');
  c_fail_hour constant integer := private.mcp_limit(p_limits, 'code_failures_per_hour');
  c_fail_day constant integer := private.mcp_limit(p_limits, 'code_failures_per_day');
  c_user_day constant integer := private.mcp_limit(p_limits, 'code_emails_per_user_per_day');
  c_day constant integer := private.mcp_limit(p_limits, 'code_emails_per_day');
  c_month constant integer := private.mcp_limit(p_limits, 'code_emails_per_month');
  v_summary text := btrim(coalesce(p_summary, ''));
  v_now timestamptz;
  v_day_start timestamptz;
  v_until_tomorrow integer;
  v_lock integer;
  v_pending private.mcp_confirmations%rowtype;
  v_user_today integer;
  v_all_today integer;
  v_all_month integer;
begin
  if p_confirmation_id is null or p_user_id is null or p_client_id is null or p_request_id is null
    or p_tool is null or p_tool !~ '^[a-z][a-z0-9_]{2,63}$'
    or p_input_hash is null or p_input_hash !~ '^[0-9a-f]{64}$'
    or p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$'
    or length(v_summary) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'confirmation input is invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('ourmu.mcp_user:' || p_user_id::text, 0));
  v_now := clock_timestamp();

  if not coalesce((select s.enabled from private.mcp_settings s where s.id), false) then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'agent_access_off', null);
  end if;
  if not exists (
    select 1 from private.mcp_grants g join public.profiles p on p.id = g.user_id
    where g.user_id = p_user_id and g.client_id = p_client_id and g.revoked_at is null
      and p.access_status = 'active') then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'grant_missing', null);
  end if;
  v_lock := private.mcp_confirmation_lock_seconds(p_user_id, v_now, c_fail_hour, c_fail_day);
  if v_lock is not null then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'confirmation_locked', v_lock);
  end if;

  select * into v_pending from private.mcp_confirmations c
    where c.user_id = p_user_id and c.tool = p_tool and c.used_at is null and c.invalidated_at is null
    for update;
  if found then
    if v_pending.input_hash = p_input_hash and v_pending.client_id = p_client_id
      and v_pending.expires_at > v_now and v_pending.attempts < c_attempts then
      return jsonb_build_object('status', 'reused', 'confirmation_id', v_pending.id,
        'expires_at', v_pending.expires_at, 'method', v_pending.method);
    end if;
    update private.mcp_confirmations set invalidated_at = v_now,
      invalidated_reason = case when v_pending.expires_at <= v_now then 'expired'
        when v_pending.attempts >= c_attempts then 'exhausted' else 'superseded' end
      where id = v_pending.id;
  end if;

  perform pg_advisory_xact_lock(87005, 4);
  v_now := clock_timestamp();
  v_day_start := date_trunc('day', v_now at time zone 'UTC') at time zone 'UTC';
  v_until_tomorrow := ceil(extract(epoch from v_day_start + interval '1 day' - v_now))::integer + 60;
  select count(*) filter (where c.user_id = p_user_id and c.created_at >= v_day_start)::integer,
      count(*) filter (where c.created_at >= v_day_start)::integer,
      count(*)::integer
    into v_user_today, v_all_today, v_all_month
    from private.mcp_confirmations c
    where c.email_counted and c.created_at > v_now - interval '31 days';
  if v_user_today + 1 > c_user_day then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'code_budget_user_day', v_until_tomorrow);
  end if;
  if v_all_today + 1 > c_day then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'code_budget_day', v_until_tomorrow);
  end if;
  if v_all_month + 1 > c_month then
    return private.mcp_refuse(p_user_id, p_client_id, v_now, 'code_budget_month', 86400);
  end if;

  insert into private.mcp_confirmations (id, user_id, client_id, tool, input_hash, summary, code_hash,
    created_request_id, created_at, expires_at)
  values (p_confirmation_id, p_user_id, p_client_id, p_tool, p_input_hash, v_summary, p_code_hash,
    p_request_id, v_now, v_now + make_interval(secs => c_ttl));
  return jsonb_build_object('status', 'created', 'confirmation_id', p_confirmation_id,
    'expires_at', v_now + make_interval(secs => c_ttl), 'method', 'email_code');
end;
$$;

-- The code email could not be sent: drop the pending confirmation so the next
-- step-1 call makes a new one. p_refund_email gives the budget unit back when
-- the provider never accepted the message. Returns false when it was not pending.
create function public.mcp_discard_confirmation(
  p_confirmation_id uuid, p_user_id uuid, p_refund_email boolean default false
) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if p_confirmation_id is null or p_user_id is null then
    raise exception using errcode = '22023', message = 'confirmation input is invalid';
  end if;
  update private.mcp_confirmations c
    set invalidated_at = now(), invalidated_reason = 'email_failed',
      email_counted = c.email_counted and not coalesce(p_refund_email, false)
    where c.id = p_confirmation_id and c.user_id = p_user_id
      and c.used_at is null and c.invalidated_at is null;
  return found;
end;
$$;

-- Step 2 of a critical tool: check the code and claim the confirmation in one
-- step, so two calls can never both run on one code. Returns
-- {"status":…,"attempts_left":…|null,"retry_after_seconds":…|null}:
--   consumed       claimed for p_request_id; run the command, then call
--                  mcp_release_confirmation only if it failed in a retryable way
--   wrong_code     counted against this confirmation and against the user
--   exhausted      no attempts left on this confirmation; start again
--   locked         too many wrong codes across the user's confirmations
--   input_changed  the arguments or the state behind the summary changed
--   expired, used, superseded, not_found
-- Every claim, right or wrong, uses one of the confirmation's attempts.
create function public.mcp_consume_confirmation(
  p_confirmation_id uuid,
  p_user_id uuid,
  p_client_id uuid,
  p_tool text,
  p_input_hash text,
  p_code_hash text,
  p_request_id uuid,
  p_limits jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c_attempts constant integer := private.mcp_limit(p_limits, 'confirmation_max_attempts');
  c_fail_hour constant integer := private.mcp_limit(p_limits, 'code_failures_per_hour');
  c_fail_day constant integer := private.mcp_limit(p_limits, 'code_failures_per_day');
  v_now timestamptz;
  v_lock integer;
  v_row private.mcp_confirmations%rowtype;
  v_attempts integer;
begin
  if p_confirmation_id is null or p_user_id is null or p_client_id is null or p_request_id is null
    or p_tool is null
    or p_input_hash is null or p_input_hash !~ '^[0-9a-f]{64}$'
    or p_code_hash is null or p_code_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'confirmation input is invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('ourmu.mcp_user:' || p_user_id::text, 0));
  v_now := clock_timestamp();

  v_lock := private.mcp_confirmation_lock_seconds(p_user_id, v_now, c_fail_hour, c_fail_day);
  if v_lock is not null then
    return jsonb_build_object('status', 'locked', 'attempts_left', null, 'retry_after_seconds', v_lock);
  end if;

  select * into v_row from private.mcp_confirmations c
    where c.id = p_confirmation_id and c.user_id = p_user_id and c.client_id = p_client_id and c.tool = p_tool
    for update;
  if not found then
    return jsonb_build_object('status', 'not_found', 'attempts_left', null, 'retry_after_seconds', null);
  end if;
  if v_row.used_at is not null then
    return jsonb_build_object('status', 'used', 'attempts_left', null, 'retry_after_seconds', null);
  end if;
  if v_row.invalidated_at is not null then
    return jsonb_build_object('status', case when v_row.invalidated_reason = 'exhausted' then 'exhausted'
      when v_row.invalidated_reason = 'expired' then 'expired' else 'superseded' end,
      'attempts_left', null, 'retry_after_seconds', null);
  end if;
  if v_row.expires_at <= v_now then
    return jsonb_build_object('status', 'expired', 'attempts_left', null, 'retry_after_seconds', null);
  end if;
  if v_row.attempts >= c_attempts then
    return jsonb_build_object('status', 'exhausted', 'attempts_left', 0, 'retry_after_seconds', null);
  end if;
  if v_row.input_hash <> p_input_hash then
    return jsonb_build_object('status', 'input_changed', 'attempts_left', c_attempts - v_row.attempts,
      'retry_after_seconds', null);
  end if;

  v_attempts := v_row.attempts + 1;
  -- Both sides are hashed again so the comparison time says nothing about
  -- how much of the stored fingerprint matched.
  if sha256(convert_to(v_row.code_hash, 'UTF8')) = sha256(convert_to(p_code_hash, 'UTF8')) then
    update private.mcp_confirmations
      set attempts = v_attempts, used_at = v_now, used_request_id = p_request_id
      where id = v_row.id;
    insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
    values (p_user_id, 'mcp_confirmation.consumed', 'mcp_confirmation', v_row.id, p_request_id,
      jsonb_build_object('channel', 'mcp', 'tool', v_row.tool, 'client_id', v_row.client_id,
        'method', v_row.method, 'attempts', v_attempts, 'requested_request_id', v_row.created_request_id));
    return jsonb_build_object('status', 'consumed', 'attempts_left', c_attempts - v_attempts,
      'retry_after_seconds', null);
  end if;

  update private.mcp_confirmations
    set attempts = v_attempts,
      invalidated_at = case when v_attempts >= c_attempts then v_now end,
      invalidated_reason = case when v_attempts >= c_attempts then 'exhausted' end
    where id = v_row.id;
  insert into private.mcp_confirmation_failures (user_id, confirmation_id, failed_at)
    values (p_user_id, v_row.id, v_now);
  v_lock := private.mcp_confirmation_lock_seconds(p_user_id, v_now, c_fail_hour, c_fail_day);
  if v_lock is not null then
    insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
    values (p_user_id, 'mcp_confirmation.locked', 'mcp_confirmation', v_row.id, p_request_id,
      jsonb_build_object('channel', 'mcp', 'tool', v_row.tool, 'client_id', v_row.client_id,
        'retry_after_seconds', v_lock));
    return jsonb_build_object('status', 'locked', 'attempts_left', null, 'retry_after_seconds', v_lock);
  end if;
  return jsonb_build_object('status', case when v_attempts >= c_attempts then 'exhausted' else 'wrong_code' end,
    'attempts_left', c_attempts - v_attempts, 'retry_after_seconds', null);
end;
$$;

-- The command failed in a retryable way after its confirmation was claimed:
-- make the same code usable again until it expires. The claim's attempt stays
-- counted. Returns false when nothing was released (not claimed by this
-- request, expired, or a newer confirmation is pending for the tool).
create function public.mcp_release_confirmation(
  p_confirmation_id uuid, p_user_id uuid, p_request_id uuid
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_row private.mcp_confirmations%rowtype;
begin
  if p_confirmation_id is null or p_user_id is null or p_request_id is null then
    raise exception using errcode = '22023', message = 'confirmation input is invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('ourmu.mcp_user:' || p_user_id::text, 0));
  select * into v_row from private.mcp_confirmations c
    where c.id = p_confirmation_id and c.user_id = p_user_id for update;
  if not found or v_row.used_request_id is distinct from p_request_id
    or v_row.invalidated_at is not null or v_row.expires_at <= clock_timestamp()
    or exists (select 1 from private.mcp_confirmations c
      where c.user_id = v_row.user_id and c.tool = v_row.tool and c.id <> v_row.id
        and c.used_at is null and c.invalidated_at is null) then
    return false;
  end if;
  update private.mcp_confirmations set used_at = null, used_request_id = null where id = v_row.id;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
  values (p_user_id, 'mcp_confirmation.released', 'mcp_confirmation', v_row.id, p_request_id,
    jsonb_build_object('channel', 'mcp', 'tool', v_row.tool, 'client_id', v_row.client_id));
  return true;
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Retention. Called by the maintenance route as its own RPC. Audit events
-- are never pruned, so grant, settings and confirmation history stays there.
-- ---------------------------------------------------------------------------
create function public.mcp_prune(p_retention_days integer default 90) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_days integer := coalesce(p_retention_days, 90);
  v_calls integer;
  v_confirmations integer;
  v_failures integer;
begin
  -- The monthly email budgets read 31 days back.
  if v_days not between 35 and 3650 then
    raise exception using errcode = '22023', message = 'retention must be between 35 and 3650 days';
  end if;
  delete from private.mcp_tool_calls where created_at < now() - make_interval(days => v_days);
  get diagnostics v_calls = row_count;
  delete from private.mcp_confirmations where created_at < now() - make_interval(days => v_days);
  get diagnostics v_confirmations = row_count;
  delete from private.mcp_confirmation_failures where failed_at < now() - interval '7 days';
  get diagnostics v_failures = row_count;
  return jsonb_build_object('tool_calls', v_calls, 'confirmations', v_confirmations,
    'confirmation_failures', v_failures);
end;
$$;

revoke all on function
  public.mcp_get_settings(),
  public.mcp_set_settings(uuid, boolean, boolean, uuid),
  public.mcp_resolve_grant(uuid, uuid, integer, uuid),
  public.mcp_upsert_grant(uuid, uuid, text, text, boolean, uuid),
  public.mcp_revoke_grants(uuid, boolean, uuid, uuid, text, uuid),
  public.mcp_list_grants(uuid, boolean),
  public.mcp_begin_tool_call(uuid, uuid, uuid, text, text, text, text, integer, jsonb),
  public.mcp_finish_tool_call(uuid, uuid, text, text, boolean, jsonb, integer, uuid[]),
  public.mcp_recent_calls(uuid, integer, timestamptz),
  public.mcp_calls_for_requests(uuid[]),
  public.mcp_create_confirmation(uuid, uuid, uuid, text, text, text, text, uuid, jsonb),
  public.mcp_discard_confirmation(uuid, uuid, boolean),
  public.mcp_consume_confirmation(uuid, uuid, uuid, text, text, text, uuid, jsonb),
  public.mcp_release_confirmation(uuid, uuid, uuid),
  public.mcp_prune(integer)
  from public, anon, authenticated;
grant execute on function
  public.mcp_get_settings(),
  public.mcp_set_settings(uuid, boolean, boolean, uuid),
  public.mcp_resolve_grant(uuid, uuid, integer, uuid),
  public.mcp_upsert_grant(uuid, uuid, text, text, boolean, uuid),
  public.mcp_revoke_grants(uuid, boolean, uuid, uuid, text, uuid),
  public.mcp_list_grants(uuid, boolean),
  public.mcp_begin_tool_call(uuid, uuid, uuid, text, text, text, text, integer, jsonb),
  public.mcp_finish_tool_call(uuid, uuid, text, text, boolean, jsonb, integer, uuid[]),
  public.mcp_recent_calls(uuid, integer, timestamptz),
  public.mcp_calls_for_requests(uuid[]),
  public.mcp_create_confirmation(uuid, uuid, uuid, text, text, text, text, uuid, jsonb),
  public.mcp_discard_confirmation(uuid, uuid, boolean),
  public.mcp_consume_confirmation(uuid, uuid, uuid, text, text, text, uuid, jsonb),
  public.mcp_release_confirmation(uuid, uuid, uuid),
  public.mcp_prune(integer)
  to service_role;

notify pgrst, 'reload schema';
commit;
