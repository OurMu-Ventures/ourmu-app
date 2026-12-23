-- Apply together with 20261223140000_mcp_server.sql, before deploying the MCP
-- server (agent access). One read-only function for the consent page; inert
-- until agent access is switched on.
begin;

-- Which app is asking, for one pending OAuth authorization request.
--
-- The consent page must know the client (id, name, redirect address) before it
-- may ask Supabase Auth about the request: when Supabase already remembers the
-- user's consent, its own "authorization details" call issues the code at
-- once, which would skip the portal's checks (revoked grant, two-factor age,
-- kill switch). This reads the request straight from the Auth tables and
-- changes nothing.
--
-- `status` is one of:
--   pending      the request is open; the other keys are set.
--                `consent_on_record` says whether Supabase Auth holds an
--                unrevoked consent of p_user_id for this client: only then can
--                its details call issue the code by itself.
--   expired      it ran out of time
--   closed       it was already approved or denied
--   not_found    no such request
--   unavailable  the Auth tables could not be read (OAuth server not set up,
--                or this role may not read them): the page refuses
--
-- The Auth tables belong to Supabase Auth and are created when its OAuth
-- server is enabled, so they are read dynamically: the function can be created
-- and linted on a database that does not have them.
create function public.mcp_authorization_client(p_authorization_id text, p_user_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_status text;
  v_expires_at timestamptz;
  v_user_id uuid;
  v_redirect_uri text;
  v_resource text;
  v_scope text;
  v_state text;
  v_consent boolean;
  v_client_id uuid;
  v_client_name text;
  v_client_deleted boolean;
  v_found integer;
begin
  if p_user_id is null or p_authorization_id is null or p_authorization_id !~ '^[A-Za-z0-9_-]{16,128}$' then
    raise exception using errcode = '22023', message = 'authorization id is invalid';
  end if;
  begin
    execute
      'select a.status::text, a.expires_at, a.user_id, a.redirect_uri, a.resource, a.scope, a.state, '
      '       c.id, c.client_name, c.deleted_at is not null, '
      '       exists (select 1 from auth.oauth_consents k '
      '               where k.user_id = $2 and k.client_id = c.id and k.revoked_at is null) '
      'from auth.oauth_authorizations a '
      'join auth.oauth_clients c on c.id = a.client_id '
      'where a.authorization_id = $1'
      into v_status, v_expires_at, v_user_id, v_redirect_uri, v_resource, v_scope, v_state,
        v_client_id, v_client_name, v_client_deleted, v_consent
      using p_authorization_id, p_user_id;
    get diagnostics v_found = row_count;
  exception
    when undefined_table or undefined_column or undefined_object
      or invalid_schema_name or insufficient_privilege then
      return jsonb_build_object('status', 'unavailable');
  end;
  if v_found = 0 or v_client_deleted then
    return jsonb_build_object('status', 'not_found');
  end if;
  if v_status <> 'pending' then
    return jsonb_build_object('status', 'closed');
  end if;
  if v_expires_at <= now() then
    return jsonb_build_object('status', 'expired');
  end if;
  return jsonb_build_object(
    'status', 'pending',
    'client_id', v_client_id,
    'client_name', v_client_name,
    'redirect_uri', v_redirect_uri,
    'resource', v_resource,
    'scope', v_scope,
    'state', v_state,
    'user_id', v_user_id,
    'consent_on_record', v_consent,
    'expires_at', v_expires_at);
end;
$$;

revoke all on function public.mcp_authorization_client(text, uuid) from public, anon, authenticated;
grant execute on function public.mcp_authorization_client(text, uuid) to service_role;

-- A grant is reusable consent. An approval is single-use authorization for
-- one resource and one redirect. A session inherits only that authorization.
create table private.mcp_oauth_approvals (
  authorization_id text primary key,
  user_id uuid not null,
  client_id uuid not null,
  resource text not null,
  redirect_uri text not null,
  grant_epoch timestamptz not null,
  expires_at timestamptz not null
);
create index mcp_oauth_approvals_client on private.mcp_oauth_approvals (user_id, client_id, expires_at);
create index mcp_oauth_approvals_expiry on private.mcp_oauth_approvals (expires_at);

create table private.mcp_oauth_sessions (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  user_id uuid not null,
  client_id uuid not null,
  exchange_xid xid8 not null,
  authorization_id text unique,
  resource text,
  grant_epoch timestamptz
);
create index mcp_oauth_sessions_exchange on private.mcp_oauth_sessions (exchange_xid)
  where authorization_id is null;
alter table private.mcp_oauth_approvals enable row level security;
alter table private.mcp_oauth_sessions enable row level security;
revoke all on table private.mcp_oauth_approvals, private.mcp_oauth_sessions
  from public, anon, authenticated, service_role;

-- v2.199 GoTrue inserts the session and destroys the used authorization in
-- the same exchange transaction. Capture candidate sessions before that delete.
-- No timestamps, client assertions, or refresh requests can create a binding.
create function private.mcp_capture_oauth_session() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (
    select 1 from private.mcp_oauth_approvals a
    where a.user_id = new.user_id and a.client_id = new.oauth_client_id and a.expires_at > now()
  ) then
    insert into private.mcp_oauth_sessions (session_id, user_id, client_id, exchange_xid)
    values (new.id, new.user_id, new.oauth_client_id, pg_current_xact_id());
  end if;
  return null;
end;
$$;

create function private.mcp_bind_oauth_session() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_session_id uuid;
begin
  -- A deletion for expiry, denial, or an authorization the portal did not
  -- record has nothing to bind. Require exactly one matching new session.
  select min(s.session_id::text)::uuid into v_session_id
  from private.mcp_oauth_sessions s
  where s.exchange_xid = pg_current_xact_id() and s.authorization_id is null
    and s.user_id = old.user_id and s.client_id = old.client_id
  having count(*) = 1;
  if v_session_id is not null then
    update private.mcp_oauth_sessions s
      set authorization_id = a.authorization_id, resource = a.resource, grant_epoch = a.grant_epoch
    from private.mcp_oauth_approvals a
    where s.session_id = v_session_id and a.authorization_id = old.authorization_id
      and a.user_id = old.user_id and a.client_id = old.client_id
      and a.resource = old.resource and a.redirect_uri = old.redirect_uri
      and a.expires_at > now() and old.status::text = 'approved';
  end if;
  delete from private.mcp_oauth_approvals a where a.authorization_id = old.authorization_id;
  return null;
end;
$$;

create function private.mcp_cleanup_unbound_oauth_session() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from private.mcp_oauth_sessions where session_id = new.session_id and authorization_id is null;
  return null;
end;
$$;

-- Keep Auth-owned tables out of app schema writes. These hooks only observe
-- Auth exchange events. A provider version without these hooks fails closed.
create trigger mcp_capture_oauth_session after insert on auth.sessions
for each row when (new.oauth_client_id is not null)
execute function private.mcp_capture_oauth_session();
create trigger mcp_bind_oauth_session after delete on auth.oauth_authorizations
for each row execute function private.mcp_bind_oauth_session();
create constraint trigger mcp_cleanup_unbound_oauth_session
after insert on private.mcp_oauth_sessions deferrable initially deferred
for each row execute function private.mcp_cleanup_unbound_oauth_session();

create function private.mcp_session_is_bound(
  p_session_id uuid, p_user_id uuid, p_client_id uuid, p_resource text, p_grant_epoch timestamptz
) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select 1 from private.mcp_oauth_sessions s
    where s.session_id = p_session_id and s.user_id = p_user_id and s.client_id = p_client_id
      and s.resource = p_resource and s.grant_epoch = p_grant_epoch
  );
$$;

create function public.mcp_record_oauth_approval(
  p_authorization_id text, p_user_id uuid, p_client_id uuid, p_client_name text,
  p_redirect_host text, p_redirect_uri text, p_resource text, p_explicit boolean,
  p_mfa_verified boolean, p_admin_grant_max_age_days integer, p_request_id uuid
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_created_at timestamptz;
  v_expires_at timestamptz;
  v_grant private.mcp_grants%rowtype;
  v_is_admin boolean;
begin
  if not coalesce((select s.enabled from private.mcp_settings s where s.id), false) then
    raise exception using errcode = '55000', message = 'agent access is switched off';
  end if;

  select a.created_at, a.expires_at into v_created_at, v_expires_at
  from auth.oauth_authorizations a
  where a.authorization_id = p_authorization_id and a.user_id = p_user_id and a.client_id = p_client_id
    and a.redirect_uri = p_redirect_uri and a.resource = p_resource
    and a.status::text = 'approved' and a.expires_at > clock_timestamp();
  if not found then return false; end if;

  select p.role = 'admin' into v_is_admin from public.profiles p
  where p.id = p_user_id and p.access_status = 'active' for no key update;
  if not found then return false; end if;

  select * into v_grant from private.mcp_grants g
  where g.user_id = p_user_id and g.client_id = p_client_id for update;
  if found and v_created_at < greatest(v_grant.sessions_from, v_grant.revoked_at) then
    return false;
  end if;

  if p_explicit is true then
    perform public.mcp_upsert_grant(
      p_user_id, p_client_id, p_client_name, p_redirect_host, p_mfa_verified, p_request_id);
    update private.mcp_grants g set redirect_uri = p_redirect_uri
    where g.user_id = p_user_id and g.client_id = p_client_id returning * into v_grant;
  elsif v_grant.id is null or v_grant.revoked_at is not null
    or v_grant.redirect_uri is distinct from p_redirect_uri
    or (v_is_admin and (
      p_admin_grant_max_age_days is null or p_admin_grant_max_age_days not between 1 and 3650
      or v_grant.mfa_verified_at is null
      or v_grant.mfa_verified_at <= now() - make_interval(days => p_admin_grant_max_age_days)
    )) then
    return false;
  end if;

  insert into private.mcp_oauth_approvals (
    authorization_id, user_id, client_id, resource, redirect_uri, grant_epoch, expires_at
  ) values (
    p_authorization_id, p_user_id, p_client_id, p_resource, p_redirect_uri, v_grant.sessions_from, v_expires_at
  ) on conflict (authorization_id) do nothing;
  return found;
end;
$$;

revoke all on function private.mcp_session_is_bound(uuid,uuid,uuid,text,timestamptz),
  private.mcp_capture_oauth_session(), private.mcp_bind_oauth_session(),
  private.mcp_cleanup_unbound_oauth_session() from public, anon, authenticated, service_role;
revoke all on function public.mcp_record_oauth_approval(text,uuid,uuid,text,text,text,text,boolean,boolean,integer,uuid)
  from public, anon, authenticated;
grant execute on function public.mcp_record_oauth_approval(text,uuid,uuid,text,text,text,text,boolean,boolean,integer,uuid)
  to service_role;

notify pgrst, 'reload schema';
commit;
