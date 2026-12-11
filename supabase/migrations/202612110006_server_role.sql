begin;

alter table public.staff_profiles drop constraint staff_profiles_role_check;
alter table public.job_logs drop constraint job_logs_check;

-- Keep historical work-log role values valid while allowing new Server logs.
alter table public.job_logs add constraint job_logs_check
check (
    (job_role = 'snooker_attendant' and entry_type in ('Table session','Equipment issue','Handover'))
    or (job_role = 'cashier' and entry_type in ('Till handover','Payment issue','Handover'))
    or (job_role in ('waitress','server') and entry_type in ('Table service','Guest request','Handover'))
    or (job_role = 'cook' and entry_type in ('Prep update','Ingredient shortage','Handover'))
    or (job_role = 'driver' and entry_type in ('Trip completed','Vehicle issue','Handover'))
    or (job_role = 'security' and entry_type in ('Patrol update','Incident','Handover'))
    or (job_role = 'bartender' and entry_type in ('Bar service','Stock shortage','Handover'))
    or (job_role = 'chef' and entry_type in ('Kitchen update','Ingredient shortage','Handover'))
    or (job_role = 'staff' and entry_type in ('Shift update','Issue','Handover'))
  );

create or replace function public.sync_waitress_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.role = 'server' and new.status = 'active' then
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

create or replace function public.manage_staff_account(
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
    if job_role is null or job_role not in ('admin','manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef') then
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


-- The trigger updates linked rows in place by staff_id. Existing sales retain
-- their original waitress_id foreign key, including sales for manual entries.
update public.staff_profiles set role = 'server' where role = 'waitress';

alter table public.staff_profiles add constraint staff_profiles_role_check check (
  role in ('admin','manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef')
);

commit;
