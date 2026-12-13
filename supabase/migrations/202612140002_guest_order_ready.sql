begin;

alter table public.table_orders add column ready_at timestamptz;
grant select (ready_at) on public.table_orders to authenticated;

create or replace function public.set_table_order_status(order_id bigint, next_status text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('orders'),'') not in ('admin','manager','cashier','server','staff') then
    raise exception 'Order access required.';
  end if;
  update public.table_orders
  set status = case when next_status = 'ready' then status else next_status end,
      ready_at = case when next_status = 'ready' then now() else ready_at end,
      handled_by = auth.uid(), handled_at = now()
  where id = order_id and (
    (status = 'pending' and next_status in ('accepted','cancelled')) or
    (status = 'accepted' and (next_status in ('served','cancelled') or
      (next_status = 'ready' and ready_at is null)))
  );
  if not found then raise exception 'This order has already changed. Refresh the queue.'; end if;
end;
$$;

create or replace function public.read_guest_table_order(table_token uuid, order_key uuid)
returns text language sql stable security definer set search_path = '' as $$
  select case when orders.status = 'accepted' and orders.ready_at is not null then 'ready' else orders.status end
  from public.table_orders orders
  join public.dining_tables tables on tables.id = orders.table_id
  where orders.request_id = order_key and tables.scan_token = table_token
$$;

commit;
