begin;
-- Dobolo (reinvest_all) activates as soon as the partner chooses it.
--
-- Nothing is paid out, the actual return is locked and the partner has just
-- accepted the agreement, so an administrator had nothing left to verify.
-- The settlement checks still run, in the same transaction as the choice. If
-- one fails, the choice is kept, stays revisable and is flagged for an
-- administrator (needs_resolution, with a maturity_instruction.held audit
-- event). Paka Paka and full withdrawals still wait for an administrator, as
-- do instructions created from a standing authorization.

-- 1. Settlement without the administrator check, for the two callers below.
--    Copied from fulfill_maturity_instruction (20261219090000); the only
--    other change is that the payout date no longer applies to Dobolo.
create function private.settle_maturity_instruction(p_actor_id uuid, p_instruction_id uuid, p_actual_roi_ugx numeric, p_payout_reference text, p_confirmation text, p_request_id uuid, p_destination_verified boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
declare
  v_instruction public.maturity_instructions%rowtype;
  v_investment public.investments%rowtype;
  v_profile public.profiles%rowtype;
  v_target public.investment_cycles%rowtype;
  v_agreement public.agreement_versions%rowtype;
  v_used_principal numeric(28,8);
  v_investor_principal numeric(28,8);
  v_projected_roi numeric(28,8);
  v_actual_payout numeric(28,8);
  v_actual_reinvest numeric(28,8);
  v_new_investment_id uuid := gen_random_uuid();
  v_return numeric(28,8);
  v_gate_enabled boolean;
  v_standing_accepted_at timestamptz;
  v_auth_agreement uuid;
  v_auth_hash text;
  v_accept_at timestamptz;
  v_accept_request uuid;
  v_accept_ua text;
  v_accept_ip bytea;
  v_receipt_id uuid;
  v_receipt_number text;
  v_submission_at timestamptz;
  v_source_cycle public.investment_cycles%rowtype;
  v_roi numeric(28,8);
  v_accepted_on_actual boolean;
  v_company_name text := 'OurMu Ventures Limited';
  v_company_address text := 'Katabbi Town Council, Entebbe, Wakiso';
begin
  if p_confirmation is null or p_confirmation not in ('FULFILL', 'PROPOSE') then
    raise exception using errcode = '22023', message = 'typed confirmation is invalid';
  end if;
  if p_actual_roi_ugx is not null
    and (p_actual_roi_ugx::text in ('NaN', 'Infinity', '-Infinity') or p_actual_roi_ugx < 0) then
    raise exception using errcode = '22023', message = 'actual ROI must be zero or more';
  end if;
  select * into v_instruction from public.maturity_instructions
  where id = p_instruction_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'maturity instruction not found';
  end if;
  if v_instruction.status = 'fulfilled' then
    return jsonb_build_object('instruction_id', p_instruction_id, 'already_fulfilled', true);
  end if;
  if v_instruction.status <> 'processing' then
    raise exception using errcode = '23514', message = 'begin processing before fulfillment';
  end if;
  select * into v_investment from public.investments
  where id = v_instruction.investment_id for update;
  if not found or (v_investment.status <> 'matured' or v_investment.payout_basis = 'reported_paid') then
    raise exception using errcode = '23514', message = 'the source investment is not matured';
  end if;
  select * into v_profile from public.profiles where id = v_instruction.investor_id for update;

  -- The payout date only concerns money leaving; Dobolo pays nothing out.
  if v_instruction.choice <> 'reinvest_all'
    and current_date < public.maturity_payout_date(v_investment.maturity_date) then
    raise exception using errcode = '23514',
      message = 'payouts are scheduled for the 15th of the month after maturity';
  end if;

  -- The cycle-wide actual return is authoritative. The share lock serializes
  -- with record_cycle_actual_return, which locks the cycle for update.
  select * into v_source_cycle from public.investment_cycles
  where id = v_investment.cycle_id for share;
  if v_source_cycle.actual_return_bps is not null then
    v_roi := private.cycle_actual_return_ugx(v_investment.principal_ugx, v_source_cycle.actual_return_bps);
    if p_actual_roi_ugx is not null and p_actual_roi_ugx is distinct from v_roi then
      raise exception using errcode = '40001',
        message = 'the actual return for this cycle differs from the submitted amount; reload before fulfilling';
    end if;
  elsif v_source_cycle.legacy_settlement then
    -- Cycles already partly settled keep the per-investment ROI workflow.
    if p_actual_roi_ugx is null then
      raise exception using errcode = '22023', message = 'actual ROI must be zero or more';
    end if;
    v_roi := p_actual_roi_ugx;
  else
    raise exception using errcode = '23514',
      message = 'the actual return for this cycle is pending; settlement is blocked until it is recorded';
  end if;

  v_projected_roi := v_instruction.projected_payout_ugx
    + v_instruction.projected_reinvest_ugx - v_investment.principal_ugx;

  if v_instruction.choice = 'withdraw_all' then
    v_actual_payout := v_investment.principal_ugx + v_roi;
    v_actual_reinvest := 0;
  elsif v_instruction.choice = 'withdraw_roi_reinvest_principal' then

    if v_instruction.requested_withdrawal_ugx is null then
      v_actual_payout := v_roi;
      v_actual_reinvest := v_investment.principal_ugx;
    else
      v_actual_payout := round((v_investment.principal_ugx + v_roi)
        * v_instruction.requested_withdrawal_ugx
        / (v_instruction.projected_payout_ugx + v_instruction.projected_reinvest_ugx), 2);
      v_actual_reinvest := v_investment.principal_ugx + v_roi - v_actual_payout;
      -- An invalid revised split is held before asking for confirmation.
      if v_actual_payout <= 0 or v_actual_reinvest < 125000 or v_actual_reinvest > coalesce(v_profile.investment_limit_ugx, 50000000)
        or v_actual_reinvest <> round(v_actual_reinvest, 2) then
        update public.maturity_instructions set needs_resolution = true,
          proposed_actual_roi_ugx = null, confirmed_actual_roi_ugx = null,
          resolution_notes = 'The revised split is outside placement limits. Please revise your withdrawal or payout plan.'
        where id = p_instruction_id;
        insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
        values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
          p_request_id, jsonb_build_object('reason', 'reinvestment amount is outside placement limits'));
        insert into public.jobs (kind, entity_type, entity_id, payload)
        values ('send_email', 'investment', v_instruction.investment_id,
          jsonb_build_object('template', 'maturity_action_needed'));
        return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
          'reason', 'reinvestment amount is outside placement limits');
      end if;
    end if;

  else
    v_actual_payout := 0;
    v_actual_reinvest := v_investment.principal_ugx + v_roi;
  end if;

  if v_actual_payout > 0 then
    if nullif(trim(coalesce(p_payout_reference, '')), '') is null then
      raise exception using errcode = '22023', message = 'an external payout reference is required';
    end if;
    if v_instruction.payout_destination_id is null then
      raise exception using errcode = '23514', message = 'a payout destination is required';
    end if;
    if not p_destination_verified then
      raise exception using errcode = '23514', message = 'the payout destination has not been verified';
    end if;
  end if;

  if v_instruction.proposed_actual_roi_ugx is null
    or v_instruction.proposed_actual_roi_ugx is distinct from v_roi
    or v_instruction.confirmed_actual_roi_ugx is distinct from v_roi then
    -- Amounts the partner accepted on this exact recorded rate need no
    -- second confirmation; projection-based choices keep the revised-amount
    -- confirmation flow.
    v_accepted_on_actual := v_instruction.amount_basis = 'actual'
      and v_instruction.basis_actual_return_bps is not distinct from v_source_cycle.actual_return_bps;
    if (v_accepted_on_actual or v_roi = v_projected_roi)
      and v_instruction.proposed_actual_roi_ugx is null then
      null;
    else
      -- The instruction row is locked above. Repeated calls from stale pages
      -- or concurrent tabs must not re-notify the partner about the same ROI.
      if v_instruction.proposed_actual_roi_ugx is not distinct from v_roi then
        return jsonb_build_object('instruction_id', p_instruction_id,
          'pending_partner_confirmation', true,
          'already_pending_partner_confirmation', true,
          'proposed_actual_roi_ugx', v_roi,
          'proposed_payout_ugx', v_actual_payout,
          'proposed_reinvest_ugx', v_actual_reinvest);
      end if;
      update public.maturity_instructions
      set proposed_actual_roi_ugx = v_roi,
        confirmed_actual_roi_ugx = null
      where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.amounts_proposed', 'maturity_instruction',
        p_instruction_id, p_request_id,
        jsonb_build_object('proposed_actual_roi_ugx', v_roi,
          'proposed_payout_ugx', v_actual_payout,
          'proposed_reinvest_ugx', v_actual_reinvest));
      insert into public.jobs (kind, entity_type, entity_id, payload)
      values ('send_email', 'investment', v_instruction.investment_id,
        jsonb_build_object('template', 'maturity_action_needed'));
      return jsonb_build_object('instruction_id', p_instruction_id,
        'pending_partner_confirmation', true,
        'proposed_actual_roi_ugx', v_roi,
        'proposed_payout_ugx', v_actual_payout,
        'proposed_reinvest_ugx', v_actual_reinvest);
    end if;
  end if;

  -- A request to notify the partner never authorizes settlement. Their
  -- confirmation may have arrived while the admin's dialog was open.
  if p_confirmation = 'PROPOSE' then
    return jsonb_build_object('instruction_id', p_instruction_id,
      'already_accepted', true);
  end if;

  if v_actual_reinvest > 0 then
    if v_instruction.target_cycle_id is null or not v_instruction.agreement_accepted then
      raise exception using errcode = '23514', message = 'an accepted destination cycle is required';
    end if;
    if v_instruction.acceptance_captured_at is null
      or v_instruction.acceptance_request_id is null
      or v_instruction.acceptance_ip_fingerprint is null then
      v_gate_enabled := false;
      v_standing_accepted_at := null;
      select g.enabled into v_gate_enabled from public.maturity_policy_gates g
      where g.name = 'current_agreement_auto_reinvest';
      if v_instruction.standing_authorization_id is not null then
        select a.authorized_at, a.agreement_version_id, a.accepted_content_hash,
               a.accepted_user_agent, a.accepted_ip_fingerprint, a.acceptance_request_id
          into v_standing_accepted_at, v_auth_agreement, v_auth_hash,
               v_accept_ua, v_accept_ip, v_accept_request
        from public.maturity_reinvest_authorizations a
        where a.id = v_instruction.standing_authorization_id
          and a.investor_id = v_instruction.investor_id
          and a.revoked_at is null;
      end if;
      if v_standing_accepted_at is null or not coalesce(v_gate_enabled, false) then
        update public.maturity_instructions
        set needs_resolution = true where id = p_instruction_id;
        insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
        values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
          p_request_id, jsonb_build_object('reason', 'partner acceptance evidence is missing'));
        return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
          'reason', 'partner acceptance evidence is missing');
      end if;
      v_accept_at := v_standing_accepted_at;
    else
      v_accept_at := v_instruction.acceptance_captured_at;
      v_accept_request := v_instruction.acceptance_request_id;
      v_accept_ua := v_instruction.acceptance_user_agent;
      v_accept_ip := v_instruction.acceptance_ip_fingerprint;
    end if;
    select * into v_target from public.investment_cycles
    where id = v_instruction.target_cycle_id for update;
    if not found or v_target.capacity_ugx is null then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'destination cycle is not valid', 'policy_version', v_instruction.policy_version));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'destination cycle is not valid');
    end if;
    if coalesce(v_instruction.policy_version, '') = 'auto_cycle_v1' then
      -- Auto assignment retains the submission-time cycle after closing.
      -- Fulfillment into a closed cycle is allowed only when submission fell
      -- inside its enrollment window and its maturity has not passed.
      v_submission_at := coalesce(v_instruction.acceptance_captured_at, v_instruction.created_at);
      if v_target.status not in ('open', 'closed') then
        update public.maturity_instructions
        set needs_resolution = true where id = p_instruction_id;
        insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
        values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
          p_request_id, jsonb_build_object('reason', 'destination cycle is not open', 'policy_version', 'auto_cycle_v1'));
        return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
          'reason', 'destination cycle is not open');
      end if;
      if v_submission_at is null or v_submission_at < v_target.opens_at or v_submission_at >= v_target.closes_at then
        update public.maturity_instructions
        set needs_resolution = true where id = p_instruction_id;
        insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
        values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
          p_request_id, jsonb_build_object('reason', 'submission fell outside the destination enrollment window', 'policy_version', 'auto_cycle_v1'));
        return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
          'reason', 'submission fell outside the destination enrollment window');
      end if;
      if v_target.maturity_date <= (now() at time zone 'Africa/Kampala')::date then
        update public.maturity_instructions
        set needs_resolution = true where id = p_instruction_id;
        insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
        values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
          p_request_id, jsonb_build_object('reason', 'destination cycle already matured', 'policy_version', 'auto_cycle_v1'));
        return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
          'reason', 'destination cycle already matured');
      end if;
    else
      if v_target.status <> 'open' or now() < v_target.opens_at
        or now() >= v_target.closes_at then
        update public.maturity_instructions
        set needs_resolution = true where id = p_instruction_id;
        insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
        values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
          p_request_id, jsonb_build_object('reason', 'destination cycle is not open'));
        return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
          'reason', 'destination cycle is not open');
      end if;
    end if;
    if v_target.agreement_version_id is distinct from v_instruction.target_agreement_version_id then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'destination agreement changed'));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'destination agreement changed');
    end if;
    if v_instruction.standing_authorization_id is not null
      and v_auth_agreement is distinct from v_target.agreement_version_id then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'standing authorization does not cover the destination agreement'));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'standing authorization does not cover the destination agreement');
    end if;
    select * into v_agreement from public.agreement_versions
    where id = v_target.agreement_version_id;
    if not found or not v_agreement.is_legally_approved or v_agreement.published_at is null then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'destination agreement is not approved'));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'destination agreement is not approved');
    end if;
    if v_actual_reinvest < 125000 or v_actual_reinvest > coalesce(v_profile.investment_limit_ugx, 50000000)
      or v_actual_reinvest <> round(v_actual_reinvest, 2) then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'reinvestment amount is outside placement limits'));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'reinvestment amount is outside placement limits');
    end if;
    select coalesce(sum(principal_ugx), 0)::numeric(28,8) into v_used_principal
    from public.investments
    where cycle_id = v_target.id and status in ('reserved', 'active') and not is_test;
    if not coalesce(v_profile.is_test, false)
      and v_used_principal + v_actual_reinvest > v_target.capacity_ugx then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'destination capacity exceeded'));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'destination capacity exceeded');
    end if;
    select coalesce(sum(principal_ugx), 0)::numeric(28,8) into v_investor_principal
    from public.investments
    where cycle_id = v_target.id and investor_id = v_instruction.investor_id
      and status in ('reserved', 'active');
    if v_investor_principal + v_actual_reinvest > coalesce(v_profile.investment_limit_ugx, 50000000) then
      update public.maturity_instructions
      set needs_resolution = true where id = p_instruction_id;
      insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
      values (p_actor_id, 'maturity_instruction.held', 'maturity_instruction', p_instruction_id,
        p_request_id, jsonb_build_object('reason', 'investor cycle limit exceeded'));
      return jsonb_build_object('instruction_id', p_instruction_id, 'held', true,
        'reason', 'investor cycle limit exceeded');
    end if;
    v_return := round(
      (v_actual_reinvest * v_target.projected_return_bps::numeric) / 10000::numeric, 8);
    insert into public.investments (
      account_id, id, investor_id, cycle_id, unit_price_ugx, principal_ugx, projected_return_bps,
      projected_return_ugx, projected_value_ugx, maturity_date, reservation_expires_at,
      status, requested_at, activated_at, record_origin, is_test, policy_version
    ) values (
      v_investment.account_id, v_new_investment_id, v_instruction.investor_id, v_target.id, v_target.unit_price_ugx,
      v_actual_reinvest, v_target.projected_return_bps, v_return,
      v_actual_reinvest + v_return, v_target.maturity_date, now(),
      'active', now(), now(), 'portal', coalesce(v_profile.is_test, false), v_instruction.policy_version
    );
    insert into public.investment_agreements (
      investment_id, investor_id, agreement_version_id, accepted_content_hash,
      accepted_at, acceptance_request_id, accepted_user_agent, accepted_ip_fingerprint
    ) values (
      v_new_investment_id, v_instruction.investor_id, v_agreement.id,
      v_agreement.content_hash, v_accept_at,
      v_accept_request, v_accept_ua,
      v_accept_ip
    );
    -- Issue the reinvestment receipt in the same transaction. Retries reuse
    -- the same receipt number via the unique investment_id guard.
    v_receipt_number := private.allocate_receipt_number(coalesce(v_profile.is_test, false));
    insert into public.investment_receipts (
      investment_id, investor_id, source, maturity_instruction_id, original_investment_id,
      receipt_number, is_test, partner_name, partner_phone, company_name, company_address,
      amount_ugx, transaction_date, account_description
    ) values (
      v_new_investment_id, v_instruction.investor_id, 'reinvestment', p_instruction_id,
      v_instruction.investment_id, v_receipt_number, coalesce(v_profile.is_test, false),
      v_profile.legal_name, v_profile.phone, v_company_name, v_company_address,
      v_actual_reinvest, (now() at time zone 'Africa/Kampala')::date,
      'Accounts payable — ' || v_profile.legal_name
    ) returning id into v_receipt_id;
  end if;

  update public.maturity_instructions set
    status = 'fulfilled',
    actual_roi_ugx = v_roi,
    actual_payout_ugx = v_actual_payout,
    actual_reinvest_ugx = v_actual_reinvest,
    payout_reference = case when v_actual_payout > 0 then trim(p_payout_reference) else null end,
    payout_verified_at = case when v_actual_payout > 0 then now() else null end,
    destination_verified = case when v_actual_payout > 0 then true else destination_verified end,
    destination_verified_at = case when v_actual_payout > 0 then now() else destination_verified_at end,
    fulfilled_investment_id = case when v_actual_reinvest > 0 then v_new_investment_id else null end,
    needs_resolution = false,
    fulfilled_at = now()
  where id = p_instruction_id;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
  values (p_actor_id, 'maturity_instruction.fulfilled', 'maturity_instruction', p_instruction_id,
    p_request_id, jsonb_build_object('actual_roi_ugx', v_roi,
      'actual_payout_ugx', v_actual_payout, 'actual_reinvest_ugx', v_actual_reinvest,
      'receipt_id', v_receipt_id, 'receipt_number', v_receipt_number,
      'assignment_basis', 'submission_time', 'cycle_id', v_instruction.target_cycle_id,
      'policy_version', coalesce(v_instruction.policy_version, 'legacy')));
  -- One email per fulfilment: a reinvestment's receipt email also reports the
  -- payout, so the separate fulfilment notice is only sent when nothing was
  -- reinvested.
  if v_actual_reinvest > 0 then
    insert into public.jobs (kind, entity_type, entity_id, payload) values
      ('generate_agreement_pdf', 'investment', v_new_investment_id, '{}'::jsonb),
      ('generate_receipt_pdf', 'investment_receipt', v_receipt_id,
        jsonb_build_object('investment_id', v_new_investment_id, 'receipt_number', v_receipt_number));
  else
    insert into public.jobs (kind, entity_type, entity_id, payload) values
      ('send_email', 'investment', v_instruction.investment_id,
        jsonb_build_object('template', 'maturity_fulfilled'));
  end if;
  return jsonb_build_object('instruction_id', p_instruction_id, 'fulfilled', true,
    'actual_payout_ugx', v_actual_payout, 'actual_reinvest_ugx', v_actual_reinvest,
    'reinvestment_id', case when v_actual_reinvest > 0 then v_new_investment_id else null end);
end;
$function$;
revoke all on function private.settle_maturity_instruction(uuid,uuid,numeric,text,text,uuid,boolean)
  from public, anon, authenticated;
grant execute on function private.settle_maturity_instruction(uuid,uuid,numeric,text,text,uuid,boolean)
  to service_role;

-- 2. The administrator's entry point keeps its signature, grants and checks.
create or replace function public.fulfill_maturity_instruction(p_admin_id uuid, p_instruction_id uuid, p_actual_roi_ugx numeric, p_payout_reference text, p_confirmation text, p_admin_aal2 boolean, p_request_id uuid, p_destination_verified boolean)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  if private.is_admin(p_admin_id) is distinct from true or p_admin_aal2 is distinct from true then
    raise exception using errcode = '42501', message = 'active administrator AAL2 required';
  end if;
  return private.settle_maturity_instruction(p_admin_id, p_instruction_id, p_actual_roi_ugx,
    p_payout_reference, p_confirmation, p_request_id, p_destination_verified);
end;
$$;

-- 3. Recording a choice is unchanged; it moves behind the new entry point.
alter function public.submit_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)
  rename to record_maturity_choice;
alter function public.record_maturity_choice(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)
  set schema private;

create function public.submit_maturity_instruction(
  p_investor_id uuid, p_investment_id uuid, p_choice public.maturity_choice,
  p_target_cycle_id uuid, p_payout_destination_id uuid, p_agreement_accepted boolean,
  p_destination_confirmed boolean, p_request_id uuid, p_user_agent text, p_ip_fingerprint bytea,
  p_requested_withdrawal_ugx numeric default null, p_custom_split boolean default false,
  p_expected_agreement_version_id uuid default null, p_expected_amount_basis text default null,
  p_expected_actual_return_bps integer default null
) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare
  v_id uuid;
  v_instruction public.maturity_instructions%rowtype;
  v_result jsonb;
begin
  if p_choice = 'reinvest_all' then
    -- Settlement updates these rows. Take the locks before recording the
    -- choice, which only shares the cycle: two partners upgrading a shared
    -- lock on the same cycle would deadlock.
    perform 1 from public.investments
      where id = p_investment_id and investor_id = p_investor_id for update;
    perform 1 from public.profiles where id = p_investor_id for update;
    perform 1 from public.investment_cycles where id = p_target_cycle_id for update;
  end if;

  v_id := private.record_maturity_choice(
    p_investor_id, p_investment_id, p_choice, p_target_cycle_id, p_payout_destination_id,
    p_agreement_accepted, p_destination_confirmed, p_request_id, p_user_agent, p_ip_fingerprint,
    p_requested_withdrawal_ugx, p_custom_split, p_expected_agreement_version_id,
    p_expected_amount_basis, p_expected_actual_return_bps);

  select * into v_instruction from public.maturity_instructions where id = v_id for update;
  -- A repeated request returns the recorded outcome and settles nothing again.
  if v_instruction.choice <> 'reinvest_all' or v_instruction.status <> 'requested'
    or v_instruction.needs_resolution then
    return v_id;
  end if;

  -- The receipt email reports an activated reinvestment, so the confirmation
  -- queued a moment ago is only kept when the choice is held.
  delete from public.jobs
  where kind = 'send_email' and entity_type = 'investment' and entity_id = p_investment_id
    and status = 'pending' and created_at = now()
    and payload = jsonb_build_object('template', 'maturity_choice_confirmed');

  -- The partner's own acceptance replaces any earlier standing authorization.
  update public.maturity_instructions
  set status = 'processing', processed_at = now(), standing_authorization_id = null
  where id = v_id;

  if exists (select 1 from public.profiles where id = p_investor_id and kyc_status = 'verified') then
    v_result := private.settle_maturity_instruction(
      p_investor_id, v_id, null, null, 'FULFILL', p_request_id, false);
  else
    insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
    values (p_investor_id, 'maturity_instruction.held', 'maturity_instruction', v_id,
      p_request_id, jsonb_build_object('reason', 'partner is not verified'));
  end if;

  if (v_result->>'fulfilled')::boolean is distinct from true then
    update public.maturity_instructions
    set status = 'requested', processed_at = null, needs_resolution = true
    where id = v_id;
    insert into public.jobs (kind, entity_type, entity_id, payload)
    values ('send_email', 'investment', p_investment_id,
      jsonb_build_object('template', 'maturity_choice_confirmed'));
  end if;
  return v_id;
end;
$$;
revoke all on function public.submit_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)
  from public, anon, authenticated;
grant execute on function public.submit_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)
  to service_role;

-- 4. An administrator can take over a held Dobolo once its cause is fixed.
--    Fulfilment repeats every check, so clearing the flag approves nothing.
create or replace function public.begin_maturity_instruction_processing(
  p_admin_id uuid, p_instruction_id uuid, p_admin_aal2 boolean, p_request_id uuid
) returns void
language plpgsql security invoker set search_path = '' as $$
declare v_instruction public.maturity_instructions%rowtype;
begin
  if not private.is_admin(p_admin_id) or not p_admin_aal2 then
    raise exception using errcode = '42501', message = 'active administrator AAL2 required';
  end if;
  select * into v_instruction from public.maturity_instructions
  where id = p_instruction_id for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'maturity instruction not found';
  end if;
  if v_instruction.status = 'processing' then return; end if;
  if v_instruction.status <> 'requested' then
    raise exception using errcode = '23514', message = 'only a requested instruction can begin processing';
  end if;
  update public.maturity_instructions
  set status = 'processing', processed_by = p_admin_id, processed_at = now(),
    needs_resolution = needs_resolution and choice <> 'reinvest_all'
  where id = p_instruction_id;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id)
  values (p_admin_id, 'maturity_instruction.processing', 'maturity_instruction',
    p_instruction_id, p_request_id);
end;
$$;
commit;
