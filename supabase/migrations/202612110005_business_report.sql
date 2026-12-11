begin;

create function public.business_report(start_day date, end_day date)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare result jsonb;
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then
    raise exception 'Manager access required.';
  end if;
  if start_day is null or end_day is null or not isfinite(start_day) or not isfinite(end_day)
      or start_day > end_day then
    raise exception 'Choose a valid date range.';
  end if;

  with sales_in_range as (
    select sale_date, amount, voided, waitress_id, payment
    from public.sales where sale_date between start_day and end_day
  ), sales_by_day as (
    select sale_date as day, coalesce(sum(amount) filter (where not voided),0) as revenue,
      count(*) filter (where not voided) as sales, count(*) filter (where voided) as voids
    from sales_in_range group by sale_date
  ), reservations_by_day as (
    select visit_date as day, count(*) as reservations from public.reservations
    where visit_date between start_day and end_day and status = 'confirmed' group by visit_date
  ), shifts_by_day as (
    select (clock_in at time zone 'Africa/Lagos')::date as day, count(*) as shifts
    from public.shifts
    where clock_in >= (start_day::timestamp at time zone 'Africa/Lagos')
      and clock_in < ((end_day + 1)::timestamp at time zone 'Africa/Lagos')
    group by 1
  ), days as (
    select day from sales_by_day union select day from reservations_by_day union select day from shifts_by_day
  ), daily as (
    select d.day, coalesce(s.revenue,0) as revenue, coalesce(s.sales,0) as sales,
      coalesce(s.voids,0) as voids, coalesce(r.reservations,0) as reservations, coalesce(h.shifts,0) as shifts
    from days d left join sales_by_day s using (day)
    left join reservations_by_day r using (day) left join shifts_by_day h using (day)
  ), by_waitress as (
    select w.id, w.name, count(*) as sales, sum(s.amount) as revenue
    from sales_in_range s join public.waitresses w on w.id = s.waitress_id
    where not s.voided group by w.id, w.name
  ), by_payment as (
    select payment, count(*) as sales, sum(amount) as revenue
    from sales_in_range where not voided group by payment
  )
  select jsonb_build_object(
    'revenue',coalesce(sum(revenue),0), 'sales',coalesce(sum(sales),0), 'voids',coalesce(sum(voids),0),
    'reservations',coalesce(sum(reservations),0), 'shifts',coalesce(sum(shifts),0),
    'daily',coalesce(jsonb_agg(to_jsonb(d) order by d.day),'[]'::jsonb),
    'waitresses',(select coalesce(jsonb_agg(to_jsonb(w) order by w.revenue desc,w.id),'[]'::jsonb) from by_waitress w),
    'payments',(select coalesce(jsonb_agg(to_jsonb(p) order by p.revenue desc,p.payment),'[]'::jsonb) from by_payment p)
  ) into result from daily d;

  return result;
end;
$$;

revoke all on function public.business_report(date,date) from public, anon, authenticated;
grant execute on function public.business_report(date,date) to authenticated;
commit;
