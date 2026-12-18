begin;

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
    'Stock Alerts', (select count(*) from public.inventory where archived_at is null and (needs_restock or quantity=0)
      and public.staff_role_for('stock') in ('admin','manager')),
    'Kitchen Stock', (select count(*) from public.inventory i where i.archived_at is null
      and (i.needs_restock or i.quantity=0) and public.staff_role()='chef' and public.kitchen_owns_stock(i.id)),
    'Stock Counts', (select count(*) from public.inventory_counts where status='pending'
      and public.staff_role_for('stock_counts') in ('admin','manager')),
    'Messages', (select count(*) from public.staff_message_recipients where staff_id=auth.uid() and read_at is null),
    'Payroll', (select count(*) from public.payroll_entries where staff_id=auth.uid() and kind='payment' and acknowledged_at is null),
    'Email Delivery', (select count(*) from public.staff_email_outbox where sent_at is null and failed_at is null
      and public.staff_role()='admin')
  ) end
$$;
revoke all on function public.staff_workspace_pending_counts() from public, anon, authenticated;
grant execute on function public.staff_workspace_pending_counts() to authenticated;

commit;
