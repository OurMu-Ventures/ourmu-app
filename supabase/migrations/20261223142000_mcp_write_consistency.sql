begin;

-- Serialize both portal and agent writers, including when no active row exists.
create function public.activate_bank_instructions(
  p_admin_id uuid, p_bank_name text, p_account_name text, p_account_number text,
  p_branch text, p_swift_code text, p_instructions text, p_request_id uuid,
  p_expected jsonb default null, p_metadata jsonb default null
) returns uuid
language plpgsql set search_path = '' as $$
declare
  v_current public.bank_instructions%rowtype;
  v_id uuid;
begin
  if private.is_admin(p_admin_id) is distinct from true then
    raise exception using errcode = '42501', message = 'active administrator required';
  end if;

  lock table public.bank_instructions in share row exclusive mode;
  select * into v_current from public.bank_instructions where is_active;
  if p_expected is not null and (
    (p_expected ->> 'id')::uuid is distinct from v_current.id
    or (p_expected ->> 'updated_at')::timestamptz is distinct from v_current.updated_at
  ) then
    raise exception using errcode = '40001', message = 'bank instructions changed';
  end if;

  update public.bank_instructions set is_active = false where id = v_current.id;
  insert into public.bank_instructions (
    bank_name, account_name, account_number, branch, swift_code, instructions, is_active, created_by
  ) values (
    p_bank_name, p_account_name, p_account_number, p_branch, p_swift_code, p_instructions, true, p_admin_id
  ) returning id into v_id;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
  values (p_admin_id, 'bank_instructions.activated', 'bank_instructions', v_id, p_request_id,
    coalesce(p_metadata, '{}'::jsonb));
  return v_id;
end;
$$;
revoke all on function public.activate_bank_instructions(uuid,text,text,text,text,text,text,uuid,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.activate_bank_instructions(uuid,text,text,text,text,text,text,uuid,jsonb,jsonb) to service_role;

-- Check the exact choice the person saw under the same locks as the normal
-- write. An object with null fields explicitly expects no prior instruction.
create function public.submit_confirmed_maturity_instruction(
  p_investor_id uuid, p_investment_id uuid, p_choice public.maturity_choice,
  p_target_cycle_id uuid, p_payout_destination_id uuid, p_agreement_accepted boolean,
  p_destination_confirmed boolean, p_request_id uuid, p_user_agent text, p_ip_fingerprint bytea,
  p_expected_instruction jsonb, p_requested_withdrawal_ugx numeric default null,
  p_custom_split boolean default false, p_expected_agreement_version_id uuid default null,
  p_expected_amount_basis text default null, p_expected_actual_return_bps integer default null,
  p_new_destination jsonb default null
) returns uuid
language plpgsql set search_path = '' as $$
declare
  v_current public.maturity_instructions%rowtype;
  v_destination public.payout_destinations%rowtype;
begin
  if jsonb_typeof(p_expected_instruction) is distinct from 'object'
    or not (p_expected_instruction ?& array['id', 'revision_count', 'updated_at']) then
    raise exception using errcode = '22023', message = 'confirmed maturity revision required';
  end if;

  perform 1 from public.investments
  where id = p_investment_id and investor_id = p_investor_id for update;
  if not found then
    raise exception using errcode = '42501', message = 'investment is not owned by this partner';
  end if;

  select * into v_current from public.maturity_instructions
  where investment_id = p_investment_id for update;
  if v_current.request_id = p_request_id then
    return v_current.id;
  end if;
  if (p_expected_instruction ->> 'id')::uuid is distinct from v_current.id
    or (p_expected_instruction ->> 'revision_count')::integer is distinct from v_current.revision_count
    or (p_expected_instruction ->> 'updated_at')::timestamptz is distinct from v_current.updated_at then
    raise exception using errcode = '40001', message = 'maturity choice changed';
  end if;

  if p_new_destination is not null then
    -- The choice and a newly supplied payout destination commit together.
    v_destination := jsonb_populate_record(null::public.payout_destinations, p_new_destination);
    insert into public.payout_destinations (
      investor_id, channel, provider_label, account_name, account_ref_ciphertext, account_ref_iv,
      account_ref_auth_tag, account_ref_fingerprint, account_last_four, key_version, is_active
    ) values (
      p_investor_id, v_destination.channel, v_destination.provider_label, v_destination.account_name,
      v_destination.account_ref_ciphertext, v_destination.account_ref_iv, v_destination.account_ref_auth_tag,
      v_destination.account_ref_fingerprint, v_destination.account_last_four, v_destination.key_version, true
    ) on conflict (investor_id, account_ref_fingerprint) do nothing
    returning id into p_payout_destination_id;
    if p_payout_destination_id is null then
      select d.id into p_payout_destination_id from public.payout_destinations d
      where d.investor_id = p_investor_id and d.account_ref_fingerprint = v_destination.account_ref_fingerprint
        and d.channel = v_destination.channel and d.provider_label = v_destination.provider_label
        and d.account_name = v_destination.account_name;
      if not found then
        raise exception using errcode = '23514', message = 'payout destination details changed';
      end if;
    end if;
  end if;

  return public.submit_maturity_instruction(
    p_investor_id, p_investment_id, p_choice, p_target_cycle_id, p_payout_destination_id,
    p_agreement_accepted, p_destination_confirmed, p_request_id, p_user_agent, p_ip_fingerprint,
    p_requested_withdrawal_ugx, p_custom_split, p_expected_agreement_version_id,
    p_expected_amount_basis, p_expected_actual_return_bps
  );
end;
$$;
revoke all on function public.submit_confirmed_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,jsonb,numeric,boolean,uuid,text,integer,jsonb) from public, anon, authenticated;
grant execute on function public.submit_confirmed_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,jsonb,numeric,boolean,uuid,text,integer,jsonb) to service_role;

create or replace function public.finalize_deposit_slip(p_id uuid, p_investor uuid)
returns boolean language plpgsql set search_path = '' as $$
begin
  perform 1 from public.investments i join public.deposit_slips d on d.investment_id = i.id
  where d.id = p_id and d.investor_id = p_investor and i.status = 'reserved'
  for update of i;
  if not found then return false; end if;

  update public.deposit_slips set state = 'ready'
  where id = p_id and investor_id = p_investor and state = 'uploading'
    and created_at > now() - interval '15 minutes';
  if found then return true; end if;
  return exists (
    select 1 from public.deposit_slips
    where id = p_id and investor_id = p_investor and state = 'ready' and expires_at > now()
  );
end;
$$;

notify pgrst, 'reload schema';
commit;
