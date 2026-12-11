begin;

alter table public.staff_profiles
  add column status text not null default 'active'
    check (status in ('active','suspended','archived'));

create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select role from public.staff_profiles where id = auth.uid() and status = 'active'
$$;

alter policy sales_read on public.sales using (
  public.staff_role() in ('admin','manager')
  or (public.staff_role() in ('cashier','staff') and recorded_by = auth.uid())
);
alter policy shifts_read on public.shifts using (
  public.staff_role() in ('admin','manager') or (public.staff_role() is not null and staff_id = auth.uid())
);
alter policy payroll_read on public.payroll_entries using (
  public.staff_role() = 'admin' or (public.staff_role() is not null and staff_id = auth.uid())
);

create or replace function public.sync_waitress_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.role = 'waitress' and new.status = 'active' then
    insert into public.waitresses (staff_id,name,active) values (new.id,new.name,true)
    on conflict (staff_id) do update set name = excluded.name, active = true
      where (waitresses.name,waitresses.active) is distinct from (excluded.name,excluded.active);
  else
    update public.waitresses set name = new.name, active = false
    where staff_id = new.id and (name is distinct from new.name or active);
  end if;
  return new;
end;
$$;
drop trigger sync_waitress_staff_profile on public.staff_profiles;
create trigger sync_waitress_staff_profile
after insert or update of name, role, status on public.staff_profiles
for each row execute function public.sync_waitress_staff_profile();

-- Coordinate check-in with account restrictions so a suspension cannot leave a new shift open.
create or replace function public.clock_in() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' for share;
  if not found then raise exception 'Staff access required.'; end if;
  insert into public.shifts(staff_id) values (auth.uid())
    on conflict (staff_id) where clock_out is null do nothing;
end;
$$;

revoke update (name,role) on public.staff_profiles from authenticated;

create function public.manage_staff_account(
  target uuid, operation text, display_name text default null, job_role text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  teammate public.staff_profiles%rowtype;
  next_status text;
begin
  if target is null or target = auth.uid() then raise exception 'Choose another staff account.'; end if;
  perform 1 from public.staff_profiles where id in (target,auth.uid()) order by id for update;
  select role into actor_role from public.staff_profiles where id = auth.uid() and status = 'active';
  if actor_role is null or actor_role not in ('admin','manager') then raise exception 'Staff management access required.'; end if;
  select * into teammate from public.staff_profiles where id = target;
  if not found then raise exception 'Staff account not found.'; end if;
  if actor_role = 'manager' and teammate.role in ('manager','admin') then
    raise exception 'Only an administrator can manage managers or administrators.';
  end if;

  if operation = 'edit' then
    if teammate.status = 'archived' then raise exception 'Reinstate the account before editing it.'; end if;
    if display_name is null or length(trim(display_name)) not between 1 and 100 then raise exception 'Enter a staff name.'; end if;
    if job_role is null or job_role not in ('admin','manager','staff','snooker_attendant','cashier','waitress','cook','driver','security','bartender','chef') then
      raise exception 'Choose a valid job role.';
    end if;
    if actor_role = 'manager' and job_role in ('admin','manager') then
      raise exception 'Only an administrator can assign management roles.';
    end if;
    update public.staff_profiles set name = trim(display_name), role = job_role where id = target;
    return;
  end if;

  next_status := case
    when operation = 'suspend' and teammate.status = 'active' then 'suspended'
    when operation = 'archive' and teammate.status in ('active','suspended') then 'archived'
    when operation = 'reinstate' and teammate.status in ('suspended','archived') then 'active'
  end;
  if next_status is null then raise exception 'That action is unavailable for this account status.'; end if;
  update public.staff_profiles set status = next_status where id = target;
  if next_status <> 'active' then
    update public.shifts set clock_out = now() where staff_id = target and clock_out is null;
  end if;
end;
$$;
revoke all on function public.manage_staff_account(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.manage_staff_account(uuid,text,text,text) to authenticated;

commit;
