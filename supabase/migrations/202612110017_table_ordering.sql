begin;

create table public.dining_tables (
  id bigint generated always as identity primary key,
  label text not null check (char_length(btrim(label)) between 1 and 40),
  scan_token uuid not null unique default gen_random_uuid(),
  active boolean not null default true
);
create unique index dining_tables_label_unique on public.dining_tables(lower(btrim(label)));

create table public.table_orders (
  id bigint generated always as identity primary key,
  request_id uuid not null unique,
  table_id bigint not null references public.dining_tables(id),
  items jsonb not null,
  total numeric(15,2) not null,
  status text not null default 'pending' check (status in ('pending','accepted','served','cancelled')),
  created_at timestamptz not null default now(),
  handled_by uuid references public.staff_profiles(id),
  handled_at timestamptz
);
create index table_orders_queue on public.table_orders(status,id desc);
alter table public.dining_tables enable row level security;
alter table public.table_orders enable row level security;
revoke all on public.dining_tables, public.table_orders from public, anon, authenticated;
grant select (id,label,scan_token,active), insert (label), update (active) on public.dining_tables to authenticated;
grant select (id,table_id,items,total,status,created_at) on public.table_orders to authenticated;
create policy dining_tables_manage on public.dining_tables for all to authenticated
  using (public.staff_role() in ('admin','manager'))
  with check (public.staff_role() in ('admin','manager'));
create policy table_orders_read on public.table_orders for select to authenticated
  using (public.staff_role() in ('admin','manager','cashier','server','staff'));

create function public.read_order_table(table_token uuid)
returns text language sql stable security definer set search_path = '' as $$
  select label from public.dining_tables where scan_token = table_token and active
$$;

create function public.submit_table_order(table_token uuid, order_key uuid, order_items jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  dining_id bigint;
  new_id bigint;
  matched integer;
  snapshot jsonb;
  order_total numeric;
begin
  if order_key is null or jsonb_typeof(order_items) is distinct from 'array' then
    raise exception 'Choose items for your order.';
  end if;
  if jsonb_array_length(order_items) not between 1 and 25 then
    raise exception 'Choose between 1 and 25 different items.';
  end if;
  select id into dining_id from public.dining_tables where scan_token = table_token and active for share;
  if not found then raise exception 'This table is unavailable for ordering. Ask a member of staff for help.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(order_key::text,0));
  select id into new_id from public.table_orders where request_id = order_key and table_id = dining_id;
  if found then return new_id; end if;

  with requested as (
    select * from jsonb_to_recordset(order_items) as r(id bigint, quantity integer, price numeric)
  )
  select count(*),jsonb_agg(jsonb_build_object(
    'id',m.id,'name',m.name,'quantity',r.quantity,'price',m.price
  ) order by m.name,m.id),sum(m.price * r.quantity)
  into matched,snapshot,order_total
  from requested r join public.menu_items m on m.id = r.id
  where m.available and r.quantity between 1 and 20 and m.price = r.price
    and (select count(*) from requested d where d.id = r.id) = 1;
  if matched <> jsonb_array_length(order_items) then
    raise exception 'The menu or prices have changed. Refresh the menu and review your order.';
  end if;
  insert into public.table_orders(request_id,table_id,items,total)
  values(order_key,dining_id,snapshot,order_total) returning id into new_id;
  return new_id;
end;
$$;

create function public.order_table_labels()
returns table (id bigint,label text) language sql stable security definer set search_path = '' as $$
  select t.id,t.label from public.dining_tables t
  where public.staff_role() in ('admin','manager','cashier','server','staff')
$$;

create function public.set_table_order_status(order_id bigint, next_status text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role(),'') not in ('admin','manager','cashier','server','staff') then
    raise exception 'Order access required.';
  end if;
  update public.table_orders set status = next_status,handled_by = auth.uid(),handled_at = now()
  where id = order_id and (
    (status = 'pending' and next_status in ('accepted','cancelled')) or
    (status = 'accepted' and next_status in ('served','cancelled'))
  );
  if not found then raise exception 'This order has already changed. Refresh the queue.'; end if;
end;
$$;

revoke all on function public.read_order_table(uuid),public.submit_table_order(uuid,uuid,jsonb),
  public.order_table_labels(),public.set_table_order_status(bigint,text) from public, anon, authenticated;
grant execute on function public.read_order_table(uuid),public.submit_table_order(uuid,uuid,jsonb) to anon, authenticated;
grant execute on function public.order_table_labels(),public.set_table_order_status(bigint,text) to authenticated;

commit;
