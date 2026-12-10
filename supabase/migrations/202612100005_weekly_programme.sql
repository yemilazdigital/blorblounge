begin;

create table public.weekly_programme (
  id smallint primary key check (id between 1 and 7),
  title text not null default '' check (length(title) <= 90),
  description text not null default '' check (length(description) <= 240),
  time_label text not null default '' check (length(time_label) <= 50),
  event_type text not null default '' check (event_type in ('','music','games','dining','special')),
  published boolean not null default false,
  check (not published or length(trim(title)) > 0)
);
insert into public.weekly_programme(id) select generate_series(1,7);
alter table public.weekly_programme enable row level security;
revoke all on public.weekly_programme from anon, authenticated;
grant select on public.weekly_programme to anon, authenticated;
grant update (title,description,time_label,event_type,published) on public.weekly_programme to authenticated;
create policy read_weekly_programme on public.weekly_programme for select to anon, authenticated
  using (published or public.staff_role() in ('admin','manager'));
create policy edit_weekly_programme on public.weekly_programme for update to authenticated
  using (public.staff_role() in ('admin','manager'))
  with check (public.staff_role() in ('admin','manager'));
create trigger audit_weekly_programme after update on public.weekly_programme
  for each row execute function public.write_audit();

commit;
