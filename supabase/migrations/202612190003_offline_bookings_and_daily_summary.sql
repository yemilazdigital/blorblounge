begin;

create table public.offline_waitstaff_submissions (
  booking_id uuid primary key references public.pending_sales(id),
  payload jsonb not null,
  received_at timestamptz not null default now()
);
alter table public.offline_waitstaff_submissions enable row level security;
revoke all on public.offline_waitstaff_submissions from public,anon,authenticated;

-- Offline waitstaff bookings are accepted only once and retain their original
-- Ibadan business date. Existing checkout and stock validation remains authoritative.
create function public.sync_offline_waitstaff_booking(
  booking_key uuid, assigned_cashier uuid, captured_at timestamptz, sale_notes text, sale_lines jsonb
) returns uuid language plpgsql security definer set search_path='' as $$
declare d public.pending_sales%rowtype; business_date date; result uuid; original_payload jsonb; submitted_payload jsonb;
begin
  if public.staff_role_for('sales') is distinct from 'server' then raise exception 'Sign in under Waitstaff and check in to synchronize bookings.'; end if;
  if booking_key is null or captured_at is null or not isfinite(captured_at)
    or captured_at>now()+interval '5 minutes' then raise exception 'Check the booking date and time.'; end if;
  submitted_payload:=jsonb_build_object('assigned_cashier',assigned_cashier,'captured_at',captured_at,'notes',coalesce(sale_notes,''),'items',sale_lines);
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  select * into d from public.pending_sales where id=booking_key for update;
  if found then
    if d.booked_by<>auth.uid() or d.booked_role<>'server' then raise exception 'This booking reference belongs to another account.'; end if;
    select payload into original_payload from public.offline_waitstaff_submissions where booking_id=d.id;
    if found and original_payload is distinct from submitted_payload then
      raise exception 'This booking was already synchronized. Review its current server status before editing.';
    end if;
    return d.id;
  end if;
  if captured_at<now()-interval '7 days' then raise exception 'This booking is over seven days old. Ask management to review it.'; end if;
  business_date := (captured_at at time zone 'Africa/Lagos')::date;
  perform public.require_open_business_day(business_date);
  result := public.save_pending_sale(booking_key,assigned_cashier,null,business_date,sale_notes,sale_lines,null);
  if business_date<>(now() at time zone 'Africa/Lagos')::date then
    update public.pending_sales set sale_date=business_date,updated_at=now(),version=version+1 where id=result;
  end if;
  insert into public.offline_waitstaff_submissions(booking_id,payload) values(result,submitted_payload);
  return result;
end;
$$;

create function public.offline_waitstaff_booking_state(booking_key uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if public.staff_role_for('sales') is distinct from 'server' then raise exception 'Waitstaff access required.'; end if;
  return (select jsonb_build_object('id',d.id,'status',d.status,'booking_number',d.booking_number)
    from public.pending_sales d where d.id=booking_key and d.booked_by=auth.uid() and d.booked_role='server');
end;
$$;
revoke all on function public.sync_offline_waitstaff_booking(uuid,uuid,timestamptz,text,jsonb),
 public.offline_waitstaff_booking_state(uuid) from public,anon,authenticated;
grant execute on function public.sync_offline_waitstaff_booking(uuid,uuid,timestamptz,text,jsonb),
 public.offline_waitstaff_booking_state(uuid) to authenticated;

-- Management summaries use the same finalized revenue and stock-cost snapshots
-- as business reports. Missing costs are expressly identified.
create table public.daily_management_summary_emails (
  business_day date not null,
  recipient_staff uuid not null references public.staff_profiles(id),
  email_id uuid not null references public.staff_email_outbox(id),
  queued_at timestamptz not null default now(),
  primary key(business_day,recipient_staff)
);
alter table public.daily_management_summary_emails enable row level security;
revoke all on public.daily_management_summary_emails from public,anon,authenticated;

create function public.management_summary_values(report_day date) returns jsonb
language sql stable security definer set search_path='' as $$
  with sales_costs as (
    select s.id,s.amount,coalesce(s.net_subtotal,s.amount) revenue,coalesce(s.vat_amount,0) vat,
      case when exists(select 1 from public.sale_items i where i.sale_id=s.id and i.kitchen_food
        and not exists(select 1 from public.sale_stock_components sc where sc.sale_id=i.sale_id and sc.menu_item_id=i.menu_item_id))
        then null when not exists(select 1 from public.sale_items i where i.sale_id=s.id and i.game_kind is null)
        then 0 else c.cost end cost
    from public.sales s
    left join lateral (
      select case when count(c.unit_cost)=count(*) then sum(-m.delta*c.unit_cost) end cost
      from public.inventory_cost_snapshots c join public.stock_movements m on m.id=c.movement_id where c.sale_id=s.id
    ) c on true
    where s.sale_date=report_day and not s.voided
  ), totals as (
    select count(*) sales_count,coalesce(sum(amount),0) collected,coalesce(sum(revenue),0) revenue,
      coalesce(sum(vat),0) vat,count(*) filter(where cost is null) missing_cost_sales,
      case when count(cost)=count(*) then coalesce(round(sum(cost),2),0) end cost
    from sales_costs
  ), expenses as (
    select coalesce(sum(amount),0) expense_total from public.operating_expenses where business_day=report_day and voided_at is null
  ), pending as (
    select count(*) pending_count,coalesce(sum(amount),0) pending_listed
    from public.pending_sales where status='pending' and sale_date<=report_day
  ), suppliers as (
    select coalesce(sum(greatest(0,public.supplier_invoice_total(i.id) -
      coalesce((select sum(p.amount) from public.supplier_payments p where p.invoice_id=i.id and p.business_day<=report_day),0))),0) due
    from public.inventory_invoices i where (i.recorded_at at time zone 'Africa/Lagos')::date<=report_day
      and not exists(select 1 from public.inventory_invoice_reversals r where r.invoice_id=i.id and r.business_day<=report_day)
  )
  select jsonb_build_object('business_day',report_day,'sales_count',t.sales_count,'collected',t.collected,
    'revenue',t.revenue,'vat',t.vat,'cost',t.cost,'missing_cost_sales',t.missing_cost_sales,
    'gross_profit',t.revenue-t.cost,'expenses',e.expense_total,'profit_after_operating_expenses',t.revenue-t.cost-e.expense_total,
    'pending_count',p.pending_count,'pending_listed',p.pending_listed,'supplier_outstanding',s.due,
    'refunds_count',(select count(*) from public.sales r where r.sale_date=report_day and r.refund_at is not null),
    'refunds_amount',(select coalesce(sum(r.amount),0) from public.sales r where r.sale_date=report_day and r.refund_at is not null),
    'closed',coalesce((select event='closed' from public.business_day_close_events where business_day=report_day order by id desc limit 1),false))
  from totals t cross join expenses e cross join pending p cross join suppliers s
$$;

create function public.queue_management_summary(report_day date) returns integer
language plpgsql security definer set search_path='' as $$
declare recipient record; summary jsonb; email_key uuid; message_text text; queued integer:=0;
begin
  if report_day is null or not isfinite(report_day) or report_day>=(now() at time zone 'Africa/Lagos')::date then
    raise exception 'Choose a completed calendar date in Ibadan.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('management-summary:'||report_day::text,0));
  summary := public.management_summary_values(report_day);
  message_text := 'Business date: ' || to_char(report_day,'DD Mon YYYY') ||
    E'\nStatus: ' || case when (summary->>'closed')::boolean then 'Closed' else 'Open — figures may change' end ||
    E'\n\nRevenue and collections\nFinalized sales: ' || (summary->>'sales_count') ||
    E'\nCollected (including VAT): ₦' || to_char((summary->>'collected')::numeric,'FM999,999,999,990.00') ||
    E'\nRevenue excluding VAT: ₦' || to_char((summary->>'revenue')::numeric,'FM999,999,999,990.00') ||
    E'\nVAT: ₦' || to_char((summary->>'vat')::numeric,'FM999,999,999,990.00') ||
    E'\nRefunds: ' || (summary->>'refunds_count') || ' · ₦' || to_char((summary->>'refunds_amount')::numeric,'FM999,999,999,990.00') ||
    E'\n\nExpenses and profit\nRecorded operating expenses: ₦' || to_char((summary->>'expenses')::numeric,'FM999,999,999,990.00') ||
    case when summary->>'gross_profit' is null then E'\nGross profit: unavailable (' || (summary->>'missing_cost_sales') || ' sales have missing stock or food costs).' ||
      E'\nProfit after operating expenses: unavailable until costs are recorded.'
    else E'\nCost of goods: ₦' || to_char((summary->>'cost')::numeric,'FM999,999,999,990.00') ||
      E'\nGross profit: ₦' || to_char((summary->>'gross_profit')::numeric,'FM999,999,999,990.00') ||
      E'\nProfit after recorded operating expenses: ₦' || to_char((summary->>'profit_after_operating_expenses')::numeric,'FM999,999,999,990.00') end ||
    E'\n\nOutstanding payments at report time\nUnpaid customer bookings through the business date: ' || (summary->>'pending_count') ||
    ' · ₦' || to_char((summary->>'pending_listed')::numeric,'FM999,999,999,990.00') || ' (menu prices before checkout adjustments)' ||
    E'\nOutstanding supplier invoices through the business date: ₦' || to_char((summary->>'supplier_outstanding')::numeric,'FM999,999,999,990.00') ||
    E'\n\nOpen the Team Portal for detailed reports and reconciliation.';
  for recipient in
    select p.id,u.email from public.staff_profiles p join auth.users u on u.id=p.id
    where p.status='active' and (p.role='admin' or p.deputy_administrator)
      and u.deleted_at is null and u.email_confirmed_at is not null and nullif(trim(u.email),'') is not null
      and not exists(select 1 from public.daily_management_summary_emails e where e.business_day=report_day and e.recipient_staff=p.id)
  loop
    insert into public.staff_email_outbox(recipient,subject,message,is_branded)
    values(recipient.email,'BiLORB Daily Management Summary · '||to_char(report_day,'DD Mon YYYY'),message_text,true)
    returning id into email_key;
    insert into public.daily_management_summary_emails(business_day,recipient_staff,email_id) values(report_day,recipient.id,email_key);
    queued:=queued+1;
  end loop;
  return queued;
end;
$$;

create function public.preview_management_summary(report_day date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if public.staff_role_for('reports') is distinct from 'admin' then raise exception 'Administrator or deputy administrator access required.'; end if;
  if report_day is null or not isfinite(report_day) or report_day>=(now() at time zone 'Africa/Lagos')::date then raise exception 'Choose a previous business date.'; end if;
  return public.management_summary_values(report_day) || jsonb_build_object('queued_recipients',
    (select count(*) from public.daily_management_summary_emails e where e.business_day=report_day));
end;
$$;

create function public.send_management_summary(report_day date) returns integer
language plpgsql security definer set search_path='' as $$
begin
  if public.staff_role_for('reports') is distinct from 'admin' then raise exception 'Administrator or deputy administrator access required.'; end if;
  return public.queue_management_summary(report_day);
end;
$$;

create function public.schedule_management_summary() returns void
language plpgsql security definer set search_path='' as $$
declare local_time timestamp := now() at time zone 'Africa/Lagos';
begin
  if extract(hour from local_time)>=9 then
    perform public.queue_management_summary(local_time::date-1);
  end if;
end;
$$;
revoke all on function public.management_summary_values(date),public.queue_management_summary(date),
 public.preview_management_summary(date),public.send_management_summary(date),public.schedule_management_summary() from public,anon,authenticated;
grant execute on function public.preview_management_summary(date),public.send_management_summary(date) to authenticated;
-- The hourly job is idempotent and uses the Ibadan clock, including after interruptions.
select cron.schedule('daily-management-summary','0 * * * *','select public.schedule_management_summary()');

commit;
