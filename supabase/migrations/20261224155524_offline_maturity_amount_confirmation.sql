begin;

-- An admin attests to evidence of the partner's in-person confirmation.
-- This accepts only a current, full-reinvestment proposal and never settles it.
create function public.record_in_person_maturity_confirmation(
  p_admin_id uuid,
  p_admin_aal2 boolean,
  p_instruction_id uuid,
  p_expected_updated_at timestamptz,
  p_target_cycle_id uuid,
  p_reinvest_ugx numeric,
  p_confirmed_on date,
  p_staff_witness text,
  p_evidence_reference text,
  p_request_id uuid
) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  v_instruction public.maturity_instructions%rowtype;
  v_source public.investments%rowtype;
  v_source_cycle public.investment_cycles%rowtype;
  v_target public.investment_cycles%rowtype;
  v_roi numeric;
  v_proposed_at timestamptz;
  v_today date := private.kampala_date();
  v_witness text := trim(p_staff_witness);
  v_evidence text := trim(p_evidence_reference);
begin
  if private.is_admin(p_admin_id) is distinct from true or p_admin_aal2 is distinct from true then
    raise exception using errcode = '42501', message = 'Active administrator two-factor authentication required';
  end if;
  if p_request_id is null or p_confirmed_on is null or not isfinite(p_confirmed_on)
    or p_confirmed_on > v_today or v_witness is null or length(v_witness) not between 3 and 160
    or v_evidence is null or length(v_evidence) not between 5 and 500
    or v_witness !~ '[^[:space:]]' or v_evidence !~ '[^[:space:]]' then
    raise exception using errcode = '22023', message = 'Enter a valid confirmation date, staff witness and evidence reference';
  end if;

  select * into v_instruction from public.maturity_instructions
    where id = p_instruction_id for update;
  if not found or v_instruction.updated_at is distinct from p_expected_updated_at
    or v_instruction.target_cycle_id is distinct from p_target_cycle_id then
    raise exception using errcode = '40001', message = 'The instruction changed. Reload and review the current proposal';
  end if;
  if v_instruction.status <> 'processing' or v_instruction.needs_resolution
    or v_instruction.choice <> 'reinvest_all' or v_instruction.projected_payout_ugx <> 0
    or v_instruction.proposed_actual_roi_ugx is null
    or v_instruction.confirmed_actual_roi_ugx is not null
    or v_instruction.fulfilled_investment_id is not null
    or not v_instruction.agreement_accepted
    or v_instruction.acceptance_captured_at is null
    or v_instruction.acceptance_user_agent is null
    or v_instruction.acceptance_request_id is null
    or v_instruction.acceptance_ip_fingerprint is null then
    raise exception using errcode = '23514', message = 'A pending full reinvestment proposal with recorded agreement acceptance is required';
  end if;

  select * into v_source from public.investments
    where id = v_instruction.investment_id for share;
  if not found or v_source.status <> 'matured' or v_source.payout_basis = 'reported_paid' then
    raise exception using errcode = '23514', message = 'An unpaid matured source investment is required';
  end if;
  select * into v_source_cycle from public.investment_cycles where id = v_source.cycle_id for share;
  v_roi := private.cycle_actual_return_ugx(v_source.principal_ugx, v_source_cycle.actual_return_bps);
  if v_source_cycle.actual_return_bps is null
    or v_roi is distinct from v_instruction.proposed_actual_roi_ugx
    or v_source.principal_ugx + v_roi is distinct from p_reinvest_ugx then
    raise exception using errcode = '40001', message = 'The proposed amount differs from the current actual return. Reload and review the current proposal';
  end if;

  select * into v_target from public.investment_cycles where id = p_target_cycle_id for share;
  if not found or v_target.status not in ('open', 'closed') or v_target.maturity_date <= v_today
    or v_target.agreement_version_id is null
    or v_target.agreement_version_id is distinct from v_instruction.target_agreement_version_id
    or (v_instruction.policy_version is distinct from 'auto_cycle_v1' and
      (v_target.status <> 'open' or now() < v_target.opens_at or now() >= v_target.closes_at))
    or (v_instruction.policy_version = 'auto_cycle_v1' and
      (v_instruction.acceptance_captured_at < v_target.opens_at or v_instruction.acceptance_captured_at >= v_target.closes_at)) then
    raise exception using errcode = '23514', message = 'The accepted destination cycle must still be eligible for reinvestment';
  end if;
  select a.created_at into v_proposed_at from public.audit_events a
    where a.entity_id = p_instruction_id and a.entity_type = 'maturity_instruction'
      and a.action = 'maturity_instruction.amounts_proposed'
      and a.metadata->>'proposed_actual_roi_ugx' is not null
      and (a.metadata->>'proposed_actual_roi_ugx')::numeric = v_roi
    order by a.created_at desc limit 1;
  if v_proposed_at is null or p_confirmed_on < private.kampala_date(v_proposed_at) then
    raise exception using errcode = '23514', message = 'The confirmation date must be on or after the current proposal';
  end if;

  update public.maturity_instructions set confirmed_actual_roi_ugx = v_roi
    where id = p_instruction_id;
  insert into public.audit_events (actor_id, action, entity_type, entity_id, request_id, metadata)
    values (p_admin_id, 'maturity_instruction.amounts_confirmed_in_person', 'maturity_instruction',
      p_instruction_id, p_request_id, jsonb_build_object(
        'confirmed_on', p_confirmed_on, 'staff_witness', v_witness, 'evidence_reference', v_evidence,
        'investor_id', v_instruction.investor_id, 'source_investment_id', v_source.id,
        'target_cycle_id', v_target.id, 'target_agreement_version_id', v_target.agreement_version_id,
        'instruction_revision', v_instruction.revision_count, 'proposed_at', v_proposed_at,
        'actual_return_bps', v_source_cycle.actual_return_bps, 'confirmed_actual_roi_ugx', v_roi,
        'reinvest_ugx', p_reinvest_ugx, 'payout_ugx', 0));
end;
$$;

revoke all on function public.record_in_person_maturity_confirmation(
  uuid, boolean, uuid, timestamptz, uuid, numeric, date, text, text, uuid
) from public, anon, authenticated;
grant execute on function public.record_in_person_maturity_confirmation(
  uuid, boolean, uuid, timestamptz, uuid, numeric, date, text, text, uuid
) to service_role;

-- Both the portal and the confirmed agent submission call this function.
-- Add the check under its source-cycle lock, keeping historical rows intact.
do $migration$
declare
  v_definition text := pg_get_functiondef(
    'public.submit_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)'::regprocedure
  );
  v_anchor constant text := '  if p_choice = ''withdraw_all'' then';
begin
  if (length(v_definition) - length(replace(v_definition, v_anchor, ''))) <> length(v_anchor) then
    raise exception 'Expected one maturity choice branch when installing the actual-return guard';
  end if;
  execute replace(v_definition, v_anchor, $guard$
  if p_choice <> 'withdraw_all' and v_source_cycle.actual_return_bps is null then
    raise exception using errcode = '23514',
      message = 'Reinvestment is available once the actual return is recorded.';
  end if;

  if p_choice = 'withdraw_all' then$guard$);
end;
$migration$;

commit;
