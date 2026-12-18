create or replace function public.staff_workspace_pending_counts()
returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when public.staff_role() is null then '{}'::jsonb else jsonb_build_object(
    'Pending Sales', (select count(*) from public.list_pending_sales() where public.staff_role_for('sales')='cashier'),
    'Pending Bookings', (select count(*) from public.list_pending_sales() where public.staff_role_for('sales')='server'),
    'Service Orders', (select count(*) from public.table_orders o where public.staff_role_for('sales')='cashier'
      and o.status='served' and not exists (select 1 from public.pending_sales b
      where b.service_order_id=o.id and b.status <> 'cancelled')),
    'My Table Orders', (select count(*) from public.table_orders o where public.staff_role_for('sales')='server'
      and o.taken_by=auth.uid() and o.status <> 'cancelled' and not exists
      (select 1 from public.pending_sales b where b.service_order_id=o.id and b.status='finalized')),
    'Table Orders', (select count(*) from public.table_orders where status in ('pending','accepted')
      and public.staff_role_for('orders') in ('admin','manager','cashier','staff','server')),
    'Bill Requests', (select count(*) from public.table_bill_requests where handled_at is null
      and public.staff_role_for('orders') in ('admin','manager','cashier','staff','server')),
    'Kitchen Orders', (select count(*) from public.table_orders where status in ('pending','accepted')
      and kitchen_items <> '[]'::jsonb and public.staff_role()='chef'),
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
