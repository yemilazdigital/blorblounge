begin;

alter table public.pending_sales
  add column kitchen_items jsonb not null default '[]'::jsonb,
  add column kitchen_stage text not null default 'new'
    check (kitchen_stage in ('new','preparing','ready','served'));

-- Existing bookings will appear without duplicating tickets already linked to table orders.
update public.pending_sales d set kitchen_items=public.kitchen_food_lines(d.items)
where d.service_order_id is null;

create function public.snapshot_pending_kitchen_items() returns trigger
language plpgsql security definer set search_path = '' as $$
declare chef_id uuid;
begin
  if new.service_order_id is not null then return new; end if;
  if tg_op='UPDATE' and new.items is not distinct from old.items then return new; end if;
  new.kitchen_items := public.kitchen_food_lines(new.items);
  if tg_op='UPDATE' and new.kitchen_items is not distinct from old.kitchen_items then return new; end if;
  new.kitchen_stage := 'new';
  if new.status='pending' and new.kitchen_items <> '[]'::jsonb then
    for chef_id in select p.id from public.staff_profiles p where p.status='active'
      and 'chef'=any(public.staff_workspace_roles(p)) order by p.id
    loop
      perform public.push_staff_notice('personal','kitchen-order','Kitchen booking updated',
        'Food items are waiting in the kitchen queue.','kitchen-orders',new.id::text,chef_id);
    end loop;
  end if;
  return new;
end;
$$;
create trigger snapshot_pending_kitchen_items before insert or update of items on public.pending_sales
for each row execute function public.snapshot_pending_kitchen_items();

create or replace function public.kitchen_orders(history_day date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.kitchen_require_chef();
  select coalesce(jsonb_agg(to_jsonb(q) order by q.created_at desc,q.id desc),'[]'::jsonb) into result
  from (
    select * from (
      select o.id::text as id,'table'::text as source,o.created_at,t.label,o.kitchen_items as items,
        o.service_note as note,p.name as waitstaff_name,
        case when o.status in ('served','cancelled') then o.status
          when o.ready_at is not null then 'ready' when k.stage is not null then k.stage else 'new' end as stage,
        case when o.status='cancelled' then 'cancelled' when b.status='finalized' then 'finalized'
          when o.taken_by is null and o.status='served' then 'completed' else 'pending' end as payment_state,
        case when b.status='finalized' then b.updated_at
          when o.status in ('served','cancelled') then coalesce(o.handled_at,o.created_at) else null end as completed_at,
        b.booking_number
      from public.table_orders o join public.dining_tables t on t.id=o.table_id
      left join public.staff_profiles p on p.id=o.taken_by
      left join public.kitchen_order_stages k on k.order_id=o.id
      left join public.pending_sales b on b.service_order_id=o.id and b.status <> 'cancelled'
      where o.kitchen_items <> '[]'::jsonb
      union all
      select d.id::text,'booking',d.created_at,'Booking BL-P-' || lpad(d.booking_number::text,6,'0'),
        d.kitchen_items,null::text,d.booked_by_name,d.kitchen_stage,d.status,
        case when d.status <> 'pending' then d.updated_at else null end,d.booking_number
      from public.pending_sales d where d.service_order_id is null and d.kitchen_items <> '[]'::jsonb
    ) all_orders
    where payment_state='pending' or
      (completed_at at time zone 'Africa/Lagos')::date=coalesce(history_day,(now() at time zone 'Africa/Lagos')::date)
  ) q;
  return result;
end;
$$;

create function public.kitchen_set_booking_stage(booking_key uuid,next_stage text) returns void
language plpgsql security definer set search_path = '' as $$
declare draft public.pending_sales%rowtype;
begin
  select * into draft from public.pending_sales where id=booking_key for update;
  if not found or draft.status <> 'pending' or draft.service_order_id is not null or draft.kitchen_items='[]'::jsonb then
    raise exception 'This booking is no longer open.';
  end if;
  if next_stage='served' then
    if not coalesce((public.staff_role_for('sales')='server' and draft.booked_by=auth.uid() and draft.booked_role='server')
      or (public.staff_role_for('sales')='cashier' and draft.cashier_id=auth.uid()),false) then
      raise exception 'Only the assigned waitstaff or cashier can mark this booking served.';
    end if;
    if draft.kitchen_stage not in ('ready','served') then raise exception 'The food is not ready for service.'; end if;
  else
    perform public.kitchen_require_chef();
    if next_stage is null or not ((draft.kitchen_stage='new' and next_stage='preparing')
      or (draft.kitchen_stage='preparing' and next_stage='ready') or draft.kitchen_stage=next_stage and next_stage in ('preparing','ready')) then
      raise exception 'Refresh the kitchen queue and check the order stage.';
    end if;
  end if;
  if draft.kitchen_stage=next_stage then return; end if;
  update public.pending_sales set kitchen_stage=next_stage where id=booking_key;
  if next_stage='ready' then
    perform public.push_staff_notice('personal','service-food-ready','Food ready to collect',
      'Kitchen marked booking BL-P-' || lpad(draft.booking_number::text,6,'0') || ' ready.',
      'pending-sales',booking_key::text,draft.booked_by);
    if draft.cashier_id <> draft.booked_by then
      perform public.push_staff_notice('personal','service-food-ready','Food ready to collect',
        'Kitchen marked booking BL-P-' || lpad(draft.booking_number::text,6,'0') || ' ready.',
        'pending-sales',booking_key::text,draft.cashier_id);
    end if;
  end if;
end;
$$;

create function public.list_pending_sales_with_kitchen() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(q) || jsonb_build_object('kitchen_stage',
    case when d.service_order_id is null and d.kitchen_items <> '[]'::jsonb then d.kitchen_stage end)
    order by q.updated_at desc,q.booking_number desc),'[]'::jsonb)
  from public.list_pending_sales() q join public.pending_sales d on d.id=q.id
$$;

revoke all on function public.snapshot_pending_kitchen_items(),public.kitchen_set_booking_stage(uuid,text),
  public.list_pending_sales_with_kitchen() from public,anon,authenticated;
grant execute on function public.kitchen_set_booking_stage(uuid,text),public.list_pending_sales_with_kitchen() to authenticated;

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
