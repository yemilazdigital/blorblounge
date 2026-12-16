begin;

create table public.staff_shift_policy (
  id boolean primary key default true check(id),
  required_roles text[] not null,
  updated_by uuid references public.staff_profiles(id),
  updated_at timestamptz not null default now()
);
insert into public.staff_shift_policy(required_roles) values (
  array['admin','deputy_administrator','manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef']
);
alter table public.staff_shift_policy enable row level security;

create function public.staff_shift_allows(account_id uuid,workspace text) returns boolean
language sql stable set search_path = '' as $$
  select workspace is not null and (
    not exists(select 1 from public.staff_shift_policy where id and workspace=any(required_roles))
    or exists(select 1 from public.shifts s where s.staff_id=account_id and s.clock_out is null)
  )
$$;

create or replace function public.staff_role_for(permission text) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when not public.staff_shift_allows(p.id,workspace.selected) then null
    when workspace.selected='deputy_administrator' then 'admin'
    when workspace.selected='manager' and (not p.manager_access_enabled or permission=any(p.manager_access_revoked))
      then 'manager_restricted'
    else workspace.selected
  end
  from public.staff_profiles p
  cross join lateral (select public.staff_workspace_role(p,public.requested_staff_workspace()) as selected) workspace
  where p.id=auth.uid() and p.status='active'
$$;

create or replace function public.clock_in() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles p where p.id=auth.uid() and p.status='active'
    and public.staff_workspace_role(p,public.requested_staff_workspace()) is not null for share;
  if not found then raise exception 'Choose an active staff workspace before checking in.'; end if;
  insert into public.shifts(staff_id) values(auth.uid())
    on conflict(staff_id) where clock_out is null do nothing;
end;
$$;

create or replace function public.clock_out() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles p where p.id=auth.uid() and p.status='active' for share;
  if not found then raise exception 'An active staff account is required to check out.'; end if;
  update public.shifts set clock_out=now() where staff_id=auth.uid() and clock_out is null;
end;
$$;

-- An account may always read its own attendance to start or end a shift.
alter policy shifts_read on public.shifts using (
  public.staff_role_for('attendance') in ('admin','manager')
  or (staff_id=auth.uid() and exists(select 1 from public.staff_profiles p where p.id=auth.uid() and p.status='active'))
);

create function public.staff_shift_access() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'required',workspace.selected=any(policy.required_roles),
    'allowed',public.staff_shift_allows(p.id,workspace.selected),
    'shift',case when s.id is not null then jsonb_build_object('id',s.id,'clock_in',s.clock_in) end,
    'required_roles',case when workspace.selected='admin' and public.staff_shift_allows(p.id,workspace.selected)
      then to_jsonb(policy.required_roles) end
  )
  from public.staff_profiles p
  cross join public.staff_shift_policy policy
  cross join lateral (select public.staff_workspace_role(p,public.requested_staff_workspace()) as selected) workspace
  left join public.shifts s on s.staff_id=p.id and s.clock_out is null
  where p.id=auth.uid() and p.status='active' and policy.id and workspace.selected is not null
$$;

create function public.set_staff_shift_roles(roles text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare previous public.staff_shift_policy%rowtype;
  result public.staff_shift_policy%rowtype;
begin
  if public.staff_role() is distinct from 'admin' or not exists (
    select 1 from public.staff_profiles where id=auth.uid() and role='admin' and status='active'
  ) then raise exception 'Administrator access on an open shift is required if check-in is enabled.'; end if;
  if roles is null or exists(select 1 from unnest(roles) r(role) where role is null or role not in (
    'admin','deputy_administrator','manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef'
  )) then raise exception 'Choose valid staff roles.'; end if;
  select * into previous from public.staff_shift_policy where id for update;
  update public.staff_shift_policy set required_roles=array(select distinct role from unnest(roles) r(role) order by role),
    updated_by=auth.uid(),updated_at=now() where id returning * into result;
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
  values(auth.uid(),'UPDATE','staff_shift_policy','true',to_jsonb(previous),to_jsonb(result));
end;
$$;

revoke all on function public.staff_shift_allows(uuid,text),public.staff_shift_access(),public.set_staff_shift_roles(text[])
  from public,anon,authenticated;
grant execute on function public.staff_shift_access(),public.set_staff_shift_roles(text[]) to authenticated;

create or replace function public.provision_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  setup jsonb := new.raw_app_meta_data -> 'bilorb_staff_setup';
begin
  -- Auth adds this server-only metadata, then confirms the email in
  -- the same transaction as account creation.
  if setup is null or exists (select 1 from public.staff_profiles where id = new.id) then
    return new;
  end if;
  perform 1 from public.staff_profiles
  where id = (setup ->> 'created_by')::uuid and status = 'active'
    and public.staff_shift_allows(id,public.staff_workspace_role(staff_profiles,setup ->> 'workspace_role'))
    and (public.staff_workspace_role(staff_profiles,setup ->> 'workspace_role') = 'admin'
      or (public.staff_workspace_role(staff_profiles,setup ->> 'workspace_role') = 'deputy_administrator'
        and (setup ->> 'role') <> 'admin'))
  for share;
  if not found then
    raise exception 'Admin access required.';
  end if;
  insert into public.staff_profiles(id, name, role)
  values (new.id, trim(setup ->> 'name'), setup ->> 'role');
  return new;
end;
$$;

create or replace function public.visible_staff_notifications() returns setof public.staff_notifications
language sql stable set search_path = '' as $$
  select n.* from public.staff_notifications n join public.staff_profiles p on p.id=n.recipient
  where p.id=auth.uid() and n.updated_at>=now()-interval '90 days'
    and public.staff_role() is not null
    and public.staff_notice_for_workspace(p,public.staff_workspace_role(p,public.requested_staff_workspace()),n.audience,n.subject_staff)
$$;

commit;
