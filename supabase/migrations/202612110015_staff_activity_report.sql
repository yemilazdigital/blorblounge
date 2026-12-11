begin;

create function public.staff_activity_report(target uuid, start_day date, end_day date)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  result jsonb;
  range_start timestamptz;
  range_end timestamptz;
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then
    raise exception 'Manager access required.';
  end if;
  if start_day is null or end_day is null or not isfinite(start_day) or not isfinite(end_day) or start_day > end_day then
    raise exception 'Choose a valid date range.';
  end if;
  if end_day - start_day >= 366 then
    raise exception 'Choose up to 366 days for an individual staff report.';
  end if;
  if not exists (select 1 from public.staff_profiles p where p.id = target) then
    raise exception 'Choose a staff member.';
  end if;
  range_start := start_day::timestamp at time zone 'Africa/Lagos';
  range_end := (end_day + 1)::timestamp at time zone 'Africa/Lagos';

  with sales_by_day as (
    select s.sale_date as day,
      count(*) filter (where w.staff_id = target and not s.voided) as served,
      coalesce(sum(s.amount) filter (where w.staff_id = target and not s.voided),0) as served_value,
      count(*) filter (where s.recorded_by = target and not s.voided) as recorded,
      coalesce(sum(s.amount) filter (where s.recorded_by = target and not s.voided),0) as recorded_value,
      count(*) filter (where s.voided) as voided
    from public.sales s join public.waitresses w on w.id = s.waitress_id
    where s.sale_date between start_day and end_day and (w.staff_id = target or s.recorded_by = target)
    group by s.sale_date
  ), shifts_in_range as (
    select h.id,h.clock_in,h.clock_out
    from public.shifts h
    where h.staff_id = target and h.clock_in < range_end
      and (h.clock_out > range_start or h.clock_in >= range_start or h.clock_out is null)
  ), shift_details as (
    select h.id,h.clock_in,h.clock_out,
      case when h.clock_out is not null then
        extract(epoch from least(h.clock_out,range_end) - greatest(h.clock_in,range_start))/3600
      end as hours
    from shifts_in_range h
  ), logs_by_day as (
    select (l.created_at at time zone 'Africa/Lagos')::date as day, count(*) as work_logs
    from public.job_logs l
    where l.staff_id = target and l.created_at >= range_start and l.created_at < range_end
    group by 1
  ), days as (
    select start_day + n as day,
      (start_day + n)::timestamp at time zone 'Africa/Lagos' as day_start,
      (start_day + n + 1)::timestamp at time zone 'Africa/Lagos' as day_end
    from generate_series(0,end_day - start_day) n
  ), shifts_by_day as (
    select d.day, count(*) filter (where h.clock_in >= d.day_start) as shifts,
      coalesce(sum(extract(epoch from least(h.clock_out,d.day_end) - greatest(h.clock_in,d.day_start))/3600)
        filter (where h.clock_out is not null),0) as hours
    from days d join shifts_in_range h on h.clock_in < d.day_end
      and (h.clock_out > d.day_start or h.clock_in >= d.day_start)
    group by d.day
  ), daily as (
    select d.day, coalesce(s.served,0) as served, coalesce(s.served_value,0) as served_value,
      coalesce(s.recorded,0) as recorded, coalesce(s.recorded_value,0) as recorded_value,
      coalesce(s.voided,0) as voided, coalesce(h.shifts,0) as shifts, coalesce(h.hours,0) as hours,
      coalesce(l.work_logs,0) as work_logs
    from days d left join sales_by_day s using (day)
    left join shifts_by_day h using (day) left join logs_by_day l using (day)
    where s.day is not null or h.day is not null or l.day is not null
  )
  select jsonb_build_object(
    'served',coalesce(sum(served),0), 'served_value',coalesce(sum(served_value),0),
    'recorded',coalesce(sum(recorded),0), 'recorded_value',coalesce(sum(recorded_value),0),
    'voided',coalesce(sum(voided),0), 'shifts',coalesce(sum(shifts),0),
    'hours',round(coalesce(sum(hours),0),2), 'work_logs',coalesce(sum(work_logs),0),
    'daily',coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object('hours',round(d.hours,2)) order by d.day),'[]'::jsonb),
    'shift_details',(select coalesce(jsonb_agg(
      jsonb_build_object('clock_in',h.clock_in,'clock_out',h.clock_out,'hours',round(h.hours,2))
      order by h.clock_in desc,h.id desc),'[]'::jsonb) from shift_details h)
  ) into result from daily d;
  return result;
end;
$$;

revoke all on function public.staff_activity_report(uuid,date,date) from public, anon, authenticated;
grant execute on function public.staff_activity_report(uuid,date,date) to authenticated;

commit;
