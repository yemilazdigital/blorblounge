begin;

alter table public.weekly_programme
  add column event_date date,
  add column start_time time,
  add column end_time time;

-- Existing weekday-only announcements are assigned their most recent matching
-- local date. Administrators can reschedule any intended future occurrence.
update public.weekly_programme
set event_date = (now() at time zone 'Africa/Lagos')::date -
  ((extract(isodow from now() at time zone 'Africa/Lagos')::int - id + 7) % 7)
where published;

alter table public.weekly_programme
  add constraint weekly_programme_published_date check (not published or event_date is not null),
  add constraint weekly_programme_date_matches_day check (event_date is null or extract(isodow from event_date)::int = id),
  add constraint weekly_programme_valid_date check (event_date is null or isfinite(event_date));

grant update (event_date,start_time,end_time) on public.weekly_programme to authenticated;

create table public.weekly_programme_history (
  id bigint generated always as identity primary key,
  day_id smallint not null check (day_id between 1 and 7),
  title text not null,
  description text not null,
  time_label text not null,
  event_type text not null,
  event_date date not null,
  start_time time,
  end_time time,
  unique (day_id,event_date,title)
);
alter table public.weekly_programme_history enable row level security;
revoke all on public.weekly_programme_history from public,anon,authenticated;
grant select on public.weekly_programme_history to anon,authenticated;
create policy read_past_programme on public.weekly_programme_history for select to anon,authenticated using (true);

create function public.archive_completed_programme() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  ended_at timestamp;
begin
  if not old.published or old.event_date is null then return new; end if;
  ended_at := case
    when old.end_time is null then (old.event_date + 1)::timestamp
    when old.start_time is not null and old.end_time <= old.start_time then old.event_date + 1 + old.end_time
    else old.event_date + old.end_time
  end;
  if ended_at <= (now() at time zone 'Africa/Lagos') and
     (new.event_date,new.title,new.start_time,new.end_time) is distinct from
       (old.event_date,old.title,old.start_time,old.end_time) then
    insert into public.weekly_programme_history(day_id,title,description,time_label,event_type,event_date,start_time,end_time)
    values(old.id,old.title,old.description,old.time_label,old.event_type,old.event_date,old.start_time,old.end_time)
    on conflict (day_id,event_date,title) do update set
      description=excluded.description,time_label=excluded.time_label,event_type=excluded.event_type,
      start_time=excluded.start_time,end_time=excluded.end_time;
  end if;
  return new;
end
$$;
revoke all on function public.archive_completed_programme() from public,anon,authenticated;
create trigger archive_completed_programme before update on public.weekly_programme
for each row execute function public.archive_completed_programme();

commit;
