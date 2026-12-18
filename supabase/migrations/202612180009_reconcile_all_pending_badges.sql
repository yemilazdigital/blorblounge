begin;

create or replace function public.inventory_counts_report() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('stock_counts');
  return (select coalesce(jsonb_agg(to_jsonb(count_entry) order by count_entry.submitted_at desc),'[]'::jsonb)
    from (
      select c.id,c.business_day,c.status,c.submitted_at,p.name as submitted_by,reviewer.name as reviewed_by,
        (select jsonb_agg(jsonb_build_object('name',line.item_name,'unit',line.stock_unit,
          'expected',line.expected,'counted',line.counted,'variance',line.counted-line.expected) order by line.item_name,line.item_id)
          from jsonb_to_recordset(c.lines) as line(item_id bigint,item_name text,stock_unit text,expected numeric,counted numeric)) as lines
      from public.inventory_counts c join public.staff_profiles p on p.id=c.submitted_by
      left join public.staff_profiles reviewer on reviewer.id=c.reviewed_by
      where c.status='pending' or c.id in (
        select recent.id from public.inventory_counts recent where recent.status <> 'pending'
        order by recent.submitted_at desc,recent.id desc limit 30
      )
      order by c.submitted_at desc,c.id desc
    ) count_entry);
end;
$$;

create or replace function public.staff_email_delivery_log()
returns table(id uuid,recipient text,subject text,created_at timestamptz,attempts integer,
  next_attempt_at timestamptz,delivery_status text,last_error text,updated_at timestamptz)
language sql stable security definer set search_path = '' as $$
  with delivery as (
    select email.id,email.recipient,email.subject,email.created_at,email.attempts,email.next_attempt_at,
      case when event.state is not null then event.state
        when email.sent_at is not null then 'sent'
        when email.failed_at is not null then 'failed'
        when email.attempts > 0 then 'retrying' else 'queued' end as delivery_status,
      email.last_error,coalesce(event.occurred_at,email.sent_at,email.failed_at,email.created_at) as updated_at
    from public.staff_email_outbox email
    left join public.staff_email_delivery_events event on event.provider_id=email.provider_id
    where public.staff_role()='admin'
  )
  select d.* from delivery d
  where d.delivery_status in ('queued','retrying','delivery_delayed') or d.id in (
    select recent.id from delivery recent where recent.delivery_status not in ('queued','retrying','delivery_delayed')
    order by recent.created_at desc,recent.id desc limit 100
  )
  order by d.created_at desc,d.id desc
$$;

create or replace function public.staff_workspace_pending_counts()
returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when public.staff_role() is null then '{}'::jsonb else jsonb_build_object(
    'Pending Sales', (select count(*) from public.list_pending_sales() where public.staff_role_for('sales')='cashier'),
    'Pending Bookings', (select count(*) from public.list_pending_sales() where public.staff_role_for('sales')='server'),
    -- Count the exact queue returned to the Table Bills and My Table Orders pages.
    'Service Orders', (select count(*) from public.service_order_queue()
      where public.staff_role_for('sales')='cashier'),
    'My Table Orders', (select count(*) from public.service_order_queue()
      where public.staff_role_for('sales')='server' and stage <> 'cancelled'
        and bill_state is distinct from 'finalized'),
    'Table Orders', (select count(*) from public.table_orders where status in ('pending','accepted')
      and public.staff_role_for('orders') in ('admin','manager','cashier','staff','server')),
    'Bill Requests', (select count(*) from public.table_bill_requests where handled_at is null
      and public.staff_role_for('orders') in ('admin','manager','cashier','staff','server')),
    'Kitchen Orders', (select count(*) from jsonb_array_elements(case when public.staff_role()='chef' then public.kitchen_orders(null) else '[]'::jsonb end) q where q->>'payment_state'='pending'),
    'Reservations', (select count(*) from public.reservations where status='pending'
      and public.staff_role_for('reservations') in ('admin','manager','cashier','staff')),
    'Stock Alerts', (select count(*) from public.inventory where archived_at is null and (quantity=0 or (quantity>0 and needs_restock))
      and public.staff_role_for('stock') in ('admin','manager')),
    'Kitchen Stock', (select count(*) from public.inventory i where i.archived_at is null
      and (i.quantity=0 or (i.quantity>0 and i.needs_restock)) and public.staff_role()='chef' and public.kitchen_owns_stock(i.id)),
    'Stock Counts', (select count(*) from public.inventory_counts c
      join public.staff_profiles p on p.id=c.submitted_by where c.status='pending'
      and public.staff_role_for('stock_counts') in ('admin','manager')),
    'Messages', (select count(*) from public.staff_message_recipients where staff_id=auth.uid() and read_at is null),
    'Payroll', (select count(*) from public.payroll_entries where staff_id=auth.uid() and kind='payment' and acknowledged_at is null),
    'Email Delivery', (select count(*) from public.staff_email_delivery_log()
      where delivery_status in ('queued','retrying','delivery_delayed'))
  ) end
$$;
revoke all on function public.staff_workspace_pending_counts() from public, anon, authenticated;
grant execute on function public.staff_workspace_pending_counts() to authenticated;

commit;
