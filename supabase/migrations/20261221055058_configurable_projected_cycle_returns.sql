begin;

alter table public.investment_cycles
  drop constraint cycle_return_fixed,
  add constraint cycle_projected_return_allowed check (projected_return_bps in (2500, 3000));

alter table public.investments drop constraint investment_origin_fields;
alter table public.investments add constraint investment_origin_fields check (
  (record_origin = 'portal' and investor_id is not null and legacy_partner_id is null
    and import_batch_id is null and source_sheet is null and source_row is null and source_key is null
    and projected_return_bps in (2500, 3000) and principal_ugx >= 125000
    and principal_ugx = round(principal_ugx, 2) and offline_authorization_id is null)
  or (record_origin = 'legacy_import' and legacy_partner_id is not null and import_batch_id is not null
    and source_sheet is not null and source_row >= 2 and source_key is not null
    and projected_return_bps in (3000, 3500) and principal_ugx >= 125000
    and reservation_expires_at is null and status in ('active', 'matured') and offline_authorization_id is null)
  or (record_origin = 'hybrid' and legacy_partner_id is not null and import_batch_id is null
    and source_sheet is null and source_row is null and source_key is null
    and projected_return_bps in (2500, 3000) and principal_ugx >= 125000
    and principal_ugx = round(principal_ugx, 2) and reservation_expires_at is null
    and status in ('active', 'matured') and offline_authorization_id is not null)
);

alter table public.offline_reinvestment_authorizations
  drop constraint offline_reinvestment_authorizations_target_return_bps_check,
  add constraint offline_reinvestment_authorizations_target_return_bps_check
    check (target_return_bps in (2500, 3000));

create function private.guard_cycle_projected_return() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.projected_return_bps is distinct from old.projected_return_bps then
    if old.status not in ('draft', 'open')
      or exists (select 1 from public.investments where cycle_id = old.id)
      or exists (select 1 from public.maturity_instructions
        where target_cycle_id = old.id)
      or exists (select 1 from public.offline_reinvestment_authorizations
        where target_cycle_id = old.id and status <> 'revoked') then
      raise exception using errcode = '23514',
        message = 'The projected return cannot change after investment terms have been committed.';
    end if;
    -- A new version invalidates any open reservation form displaying the old rate.
    if old.status = 'open' and new.agreement_version_id is not distinct from old.agreement_version_id then
      raise exception using errcode = '23514',
        message = 'Changing the projected return of an open cycle requires a new agreement version.';
    end if;
  end if;

  if new.projected_return_bps = 2500 and not exists (
    select 1 from public.agreement_versions a
    where a.id = new.agreement_version_id and a.is_legally_approved and a.published_at is not null
      and position('{{PROJECTED_RETURN_RATE}}' in a.template_markdown) > 0
  ) then
    raise exception using errcode = '23514',
      message = 'A 25% cycle requires a published, approved agreement with the projected return rate field.';
  end if;
  return new;
end;
$$;

revoke all on function private.guard_cycle_projected_return() from public, anon, authenticated;
grant execute on function private.guard_cycle_projected_return() to service_role;
create trigger cycle_projected_return_guard
  before insert or update of projected_return_bps, agreement_version_id on public.investment_cycles
  for each row execute function private.guard_cycle_projected_return();

commit;
