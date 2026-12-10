begin;

alter table public.staff_profiles drop constraint staff_profiles_role_check;
alter table public.staff_profiles add constraint staff_profiles_role_check check (
  role in ('admin','manager','staff','snooker_attendant','cashier','waitress','cook','driver','security','bartender','chef')
);

alter policy profiles_edit on public.staff_profiles
  using (public.staff_role() = 'admin' and id <> auth.uid())
  with check (public.staff_role() = 'admin' and id <> auth.uid());

alter policy reservations_read on public.reservations
  using (public.staff_role() in ('admin','manager','cashier','staff'));
alter policy reservations_edit on public.reservations
  using (public.staff_role() in ('admin','manager','cashier','staff'))
  with check (public.staff_role() in ('admin','manager','cashier','staff'));

alter policy waitresses_read on public.waitresses
  using (public.staff_role() in ('admin','manager','cashier','staff'));
alter policy sales_read on public.sales using (
  public.staff_role() in ('admin','manager')
  or (public.staff_role() in ('cashier','staff') and recorded_by = auth.uid())
);
alter policy sales_create on public.sales with check (
  public.staff_role() in ('admin','manager','cashier','staff')
  and recorded_by = auth.uid()
  and sale_date <= (now() at time zone 'Africa/Lagos')::date
  and exists (select 1 from public.waitresses w where w.id = waitress_id and w.active)
);

create table public.job_logs (
  id bigint generated always as identity primary key,
  staff_id uuid not null default auth.uid() references public.staff_profiles(id),
  job_role text not null default public.staff_role(),
  entry_type text not null,
  notes text not null check (length(trim(notes)) between 1 and 1000),
  created_at timestamptz not null default now(),
  check (
    (job_role = 'snooker_attendant' and entry_type in ('Table session','Equipment issue','Handover'))
    or (job_role = 'cashier' and entry_type in ('Till handover','Payment issue','Handover'))
    or (job_role = 'waitress' and entry_type in ('Table service','Guest request','Handover'))
    or (job_role = 'cook' and entry_type in ('Prep update','Ingredient shortage','Handover'))
    or (job_role = 'driver' and entry_type in ('Trip completed','Vehicle issue','Handover'))
    or (job_role = 'security' and entry_type in ('Patrol update','Incident','Handover'))
    or (job_role = 'bartender' and entry_type in ('Bar service','Stock shortage','Handover'))
    or (job_role = 'chef' and entry_type in ('Kitchen update','Ingredient shortage','Handover'))
    or (job_role = 'staff' and entry_type in ('Shift update','Issue','Handover'))
  )
);
create index job_logs_staff_recent on public.job_logs(staff_id,created_at desc);
create index job_logs_recent on public.job_logs(created_at desc);

alter table public.job_logs enable row level security;
revoke all on public.job_logs from anon, authenticated;
grant select on public.job_logs to authenticated;
grant insert (entry_type,notes) on public.job_logs to authenticated;
create policy read_job_logs on public.job_logs for select to authenticated
  using (public.staff_role() in ('admin','manager') or (public.staff_role() is not null and staff_id = auth.uid()));
create policy create_own_job_log on public.job_logs for insert to authenticated
  with check (staff_id = auth.uid() and job_role = public.staff_role());
create trigger audit_job_log after insert on public.job_logs
  for each row execute function public.write_audit();

commit;
