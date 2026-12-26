begin;
select no_plan();

-- Dobolo (reinvest_all) activates in the transaction that records it. A failed
-- check keeps the choice, flags it and leaves it revisable. Every other choice
-- still waits for an administrator.

select ok(not has_function_privilege(r,f,'execute'),r||' cannot execute '||f)
from unnest(array['anon','authenticated']) r, unnest(array[
  'public.submit_maturity_instruction(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)',
  'private.record_maturity_choice(uuid,uuid,public.maturity_choice,uuid,uuid,boolean,boolean,uuid,text,bytea,numeric,boolean,uuid,text,integer)',
  'private.settle_maturity_instruction(uuid,uuid,numeric,text,text,uuid,boolean)']) f;

-- Fixtures ---------------------------------------------------------------------
alter table public.investment_cycles disable trigger cycle_maturity_day_guard;
create function pg_temp.u(p text) returns uuid language sql immutable as $$ select ('d0b00000-0000-4000-8000-000000000'||p)::uuid $$;
insert into auth.users(id,email) select pg_temp.u(n),'dobolo-'||n||'@test.local' from unnest(array['001','002','003']) n;
insert into public.profiles(id,role,access_status,legal_name,email,phone,kyc_status) values
 (pg_temp.u('001'),'admin','active','Dobolo Admin','dobolo-001@test.local','+256700000401','verified'),
 (pg_temp.u('002'),'investor','active','Dobolo Partner','dobolo-002@test.local','+256700000402','verified'),
 (pg_temp.u('003'),'investor','active','Dobolo Unverified','dobolo-003@test.local','+256700000403','pending');
insert into public.agreement_versions(id,version,title,template_markdown,content_hash,is_legally_approved,approved_by,approved_at,published_at)
values(pg_temp.u('010'),'dobolo-test','Dobolo Agreement','Terms',repeat('d',64),true,pg_temp.u('001'),now(),now());
insert into public.payout_destinations(id,investor_id,channel,provider_label,account_name,account_ref_ciphertext,account_ref_iv,account_ref_auth_tag,account_ref_fingerprint,account_last_four,key_version)
values(pg_temp.u('020'),pg_temp.u('002'),'bank','Test Bank','Dobolo Partner','\x01','\x02','\x03','\xd0','0402',1);
-- The source matured today, so its payout date is weeks away.
insert into public.investment_cycles(id,name,opens_at,closes_at,maturity_date,capacity_ugx,unit_price_ugx,projected_return_bps,status,agreement_version_id,created_by,record_origin) values
 (pg_temp.u('101'),'Dobolo Open',now()-interval '1 day',now()+interval '30 days',(date_trunc('month',now()+interval '6 months')+interval '1 month - 1 day')::date,500000000,125000,3000,'open',pg_temp.u('010'),pg_temp.u('001'),'portal'),
 (pg_temp.u('102'),'Dobolo Source',now()-interval '200 days',now()-interval '190 days',current_date,500000000,125000,3000,'closed',pg_temp.u('010'),pg_temp.u('001'),'portal');
insert into public.investments(id,investor_id,cycle_id,unit_price_ugx,principal_ugx,projected_return_bps,projected_return_ugx,projected_value_ugx,maturity_date,reservation_expires_at,status,record_origin,activated_at,matured_at)
select pg_temp.u(n),pg_temp.u(p),pg_temp.u('102'),125000,1000000,3000,300000,1300000,current_date,now()-interval '190 days','matured','portal',now()-interval '180 days',now()
from (values ('201','002'),('202','002'),('203','002'),('204','002'),('205','003'),('206','002')) v(n,p);
select set_config('ourmu.recording_cycle_actual_return','on',true);
update public.investment_cycles set actual_return_bps=2500,actual_return_recorded_at=now(),actual_return_recorded_by=pg_temp.u('001'),actual_return_revision=1 where id=pg_temp.u('102');
select set_config('ourmu.recording_cycle_actual_return','off',true);

create function pg_temp.choose(p_source text,p_choice public.maturity_choice default 'reinvest_all',p_request uuid default gen_random_uuid(),p_investor text default '002',p_withdrawal numeric default null) returns uuid language sql as $$
 select public.submit_maturity_instruction(pg_temp.u(p_investor),pg_temp.u(p_source),p_choice,
  case when p_choice<>'withdraw_all' then pg_temp.u('101') end,
  case when p_choice<>'reinvest_all' then pg_temp.u('020') end,
  p_choice<>'withdraw_all',p_choice<>'reinvest_all',p_request,'test-agent','\x05',p_withdrawal,p_withdrawal is not null,
  case when p_choice<>'withdraw_all' then pg_temp.u('010') end,'actual',2500);
$$;
create function pg_temp.state(p_source text) returns text language sql as $$
 select status||case when needs_resolution then ':held' else '' end from public.maturity_instructions where investment_id=pg_temp.u(p_source)
$$;
create function pg_temp.reason(p_source text) returns text language sql as $$
 select a.metadata->>'reason' from public.audit_events a join public.maturity_instructions m on m.id=a.entity_id
 where m.investment_id=pg_temp.u(p_source) and a.action='maturity_instruction.held' order by a.created_at desc limit 1
$$;
create function pg_temp.emails(p_source text) returns bigint language sql as $$
 select count(*) from public.jobs where kind='send_email' and entity_id=pg_temp.u(p_source)
$$;
set local role service_role;

-- Immediate activation ------------------------------------------------------------
select lives_ok($$select pg_temp.choose('201',p_request=>pg_temp.u('901'))$$,'Dobolo is accepted before the payout date');
select is(pg_temp.state('201'),'fulfilled','Dobolo settles as it is chosen');
select is((select n.status||'/'||n.principal_ugx::numeric(28,2)||'/'||(n.cycle_id=pg_temp.u('101'))||'/'||(n.account_id=s.account_id)
  from public.maturity_instructions m join public.investments n on n.id=m.fulfilled_investment_id join public.investments s on s.id=m.investment_id
  where m.investment_id=pg_temp.u('201')),'active/1250000.00/true/true','the new placement is active, in the open cycle and the same account, for principal plus actual return');
select is((select a.acceptance_request_id from public.investment_agreements a join public.maturity_instructions m on m.fulfilled_investment_id=a.investment_id where m.investment_id=pg_temp.u('201')),
  pg_temp.u('901'),'the placement carries the partner''s own acceptance');
select is((select count(*) from public.investment_receipts where original_investment_id=pg_temp.u('201') and source='reinvestment'),1::bigint,'one reinvestment receipt is issued');
select is((select actor_id from public.audit_events a join public.maturity_instructions m on m.id=a.entity_id where m.investment_id=pg_temp.u('201') and a.action='maturity_instruction.fulfilled'),pg_temp.u('002'),'the audit names the partner, not an administrator');
select is((select processed_by from public.maturity_instructions where investment_id=pg_temp.u('201')),null,'no administrator is recorded as processing it');
select is(pg_temp.emails('201'),0::bigint,'no separate confirmation email, not even a cancelled one');
select is((select count(*) from public.jobs j join public.investment_receipts r on r.id=j.entity_id where r.original_investment_id=pg_temp.u('201') and j.kind='generate_receipt_pdf'),1::bigint,'the receipt email is queued once');

-- Finality and replays
select lives_ok($$select pg_temp.choose('201',p_request=>pg_temp.u('901'))$$,'a repeated request succeeds');
select is((select count(*) from public.investments where cycle_id=pg_temp.u('101')),1::bigint,'a repeated request creates nothing');
select throws_ok($$select pg_temp.choose('201')$$,'23514',null,'an activated Dobolo cannot be chosen again');
select throws_ok($$select pg_temp.choose('201','withdraw_all')$$,'23514',null,'an activated Dobolo cannot become a withdrawal');
select throws_ok($$select pg_temp.choose('202',p_investor=>'003')$$,'42501',null,'another partner cannot reinvest it');

-- Other choices still wait -----------------------------------------------------------
select lives_ok($$select pg_temp.choose('202','withdraw_all')$$,'full withdrawal recorded');
select is(pg_temp.state('202'),'requested','full withdrawal waits for an administrator');
select is(pg_temp.emails('202'),1::bigint,'full withdrawal still sends its confirmation');
select lives_ok($$select pg_temp.choose('203','withdraw_roi_reinvest_principal',p_withdrawal=>250000)$$,'Paka Paka recorded');
select is(pg_temp.state('203'),'requested','Paka Paka waits for an administrator');
select lives_ok($$select public.begin_maturity_instruction_processing(pg_temp.u('001'),(select id from public.maturity_instructions where investment_id=pg_temp.u('203')),true,gen_random_uuid())$$,'an administrator begins the Paka Paka');
select throws_ok($$select public.fulfill_maturity_instruction(pg_temp.u('001'),(select id from public.maturity_instructions where investment_id=pg_temp.u('203')),null,'REF','FULFILL',true,gen_random_uuid(),true)$$,
  '23514','payouts are scheduled for the 15th of the month after maturity','payouts still wait for the payout date');
select throws_ok($$select public.fulfill_maturity_instruction(pg_temp.u('002'),(select id from public.maturity_instructions where investment_id=pg_temp.u('203')),null,'REF','FULFILL',true,gen_random_uuid(),true)$$,
  '42501',null,'a partner cannot use the administrator entry point');
select throws_ok($$select public.fulfill_maturity_instruction(pg_temp.u('001'),(select id from public.maturity_instructions where investment_id=pg_temp.u('203')),null,'REF','FULFILL',null,gen_random_uuid(),true)$$,
  '42501',null,'two-factor authentication is still required');

-- Held: over the partner limit, then taken over by an administrator ---------------------
reset role;
insert into public.investments(id,investor_id,cycle_id,unit_price_ugx,principal_ugx,projected_return_bps,projected_return_ugx,projected_value_ugx,maturity_date,reservation_expires_at,status,record_origin,activated_at)
select pg_temp.u('301'),pg_temp.u('002'),id,125000,48000000,3000,14400000,62400000,maturity_date,now(),'active','portal',now() from public.investment_cycles where id=pg_temp.u('101');
set local role service_role;
select lives_ok($$select pg_temp.choose('204',p_request=>pg_temp.u('904'))$$,'an over-limit Dobolo keeps the choice instead of failing');
select is(pg_temp.state('204'),'requested:held','it stays pending and flagged');
select is(pg_temp.reason('204'),'investor cycle limit exceeded','the reason is recorded for administrators');
select is(pg_temp.emails('204'),1::bigint,'a held choice sends the ordinary confirmation once');
select is((select fulfilled_investment_id from public.maturity_instructions where investment_id=pg_temp.u('204')),null,'a held choice creates no placement');
select lives_ok($$select pg_temp.choose('204',p_request=>pg_temp.u('904'))$$,'repeating a held request succeeds');
select is((select count(*) from public.audit_events a join public.maturity_instructions m on m.id=a.entity_id where m.investment_id=pg_temp.u('204') and a.action='maturity_instruction.held'),1::bigint,'and is not retried or flagged twice');
reset role;
update public.profiles set investment_limit_ugx=100000000 where id=pg_temp.u('002');
set local role service_role;
select lives_ok($$select public.begin_maturity_instruction_processing(pg_temp.u('001'),(select id from public.maturity_instructions where investment_id=pg_temp.u('204')),true,gen_random_uuid())$$,'an administrator takes over once the limit is raised');
select is(pg_temp.state('204'),'processing','taking over clears the flag');
select is(public.fulfill_maturity_instruction(pg_temp.u('001'),(select id from public.maturity_instructions where investment_id=pg_temp.u('204')),null,null,'FULFILL',true,gen_random_uuid(),false)->>'fulfilled','true','and fulfils it without waiting for the payout date');

-- Held: cycle full, then revised by the partner --------------------------------------------
reset role;
update public.investment_cycles set capacity_ugx=51000000 where id=pg_temp.u('101');
set local role service_role;
select lives_ok($$select pg_temp.choose('206')$$,'Dobolo into a full cycle is recorded');
select is(pg_temp.state('206')||' '||pg_temp.reason('206'),'requested:held destination capacity exceeded','it is held for capacity');
select lives_ok($$select pg_temp.choose('206','withdraw_all')$$,'the partner can switch a held Dobolo to a withdrawal');
select is(pg_temp.state('206'),'requested','which clears the flag and waits for an administrator');
reset role;
update public.investment_cycles set capacity_ugx=500000000 where id=pg_temp.u('101');
-- A standing authorization on the row must not block the partner's own choice.
insert into public.maturity_reinvest_authorizations(id,investor_id,agreement_version_id,accepted_content_hash,accepted_user_agent,accepted_ip_fingerprint,acceptance_request_id)
values(pg_temp.u('030'),pg_temp.u('002'),pg_temp.u('010'),repeat('d',64),'test-agent','\x05',gen_random_uuid());
update public.maturity_instructions set standing_authorization_id=pg_temp.u('030') where investment_id=pg_temp.u('206');
set local role service_role;
select lives_ok($$select pg_temp.choose('206')$$,'choosing Dobolo again retries');
select is(pg_temp.state('206'),'fulfilled','and activates once there is room');

-- Held: unverified partner ---------------------------------------------------------------------
select lives_ok($$select pg_temp.choose('205',p_investor=>'003')$$,'an unverified partner''s choice is recorded');
select is(pg_temp.state('205')||' '||pg_temp.reason('205'),'requested:held partner is not verified','but never activates by itself');

select * from finish();
rollback;
