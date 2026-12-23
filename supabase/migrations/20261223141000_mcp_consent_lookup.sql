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
      'select a.status::text, a.expires_at, a.user_id, a.redirect_uri, a.scope, a.state, '
      '       c.id, c.client_name, c.deleted_at is not null, '
      '       exists (select 1 from auth.oauth_consents k '
      '               where k.user_id = $2 and k.client_id = c.id and k.revoked_at is null) '
      'from auth.oauth_authorizations a '
      'join auth.oauth_clients c on c.id = a.client_id '
      'where a.authorization_id = $1'
      into v_status, v_expires_at, v_user_id, v_redirect_uri, v_scope, v_state,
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
    'scope', v_scope,
    'state', v_state,
    'user_id', v_user_id,
    'consent_on_record', v_consent,
    'expires_at', v_expires_at);
end;
$$;

revoke all on function public.mcp_authorization_client(text, uuid) from public, anon, authenticated;
grant execute on function public.mcp_authorization_client(text, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
