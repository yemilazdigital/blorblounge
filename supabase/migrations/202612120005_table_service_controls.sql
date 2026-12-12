begin;

alter table public.menu_items
  add column ordering_paused boolean not null default false,
  add column spice_level text not null default '' check (spice_level in ('','Mild','Medium','Hot','Extra hot')),
  add column allergen_notes text not null default '' check (char_length(allergen_notes) <= 240);
grant update (ordering_paused,spice_level,allergen_notes) on public.menu_items to authenticated;

create function public.menu_order_states()
returns table (id bigint,name text,ordering_paused boolean,sold_out boolean)
language sql stable security definer set search_path = '' as $$
  select m.id,m.name,m.ordering_paused,exists (
    select 1 from public.menu_stock_links l
    join public.inventory i on i.id = l.inventory_id
    where l.menu_item_id = m.id and (i.archived_at is not null or i.quantity < l.units_per_sale)
  )
  from public.menu_items m
  where m.available or public.staff_role() in ('admin','manager')
  order by m.name,m.id
$$;

create function public.set_menu_ordering_pause(menu_id bigint, paused boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role(),'') not in ('admin','manager') then
    raise exception 'Manager or administrator access required.';
  end if;
  update public.menu_items set ordering_paused = paused where id = menu_id;
  if not found then raise exception 'Menu item unavailable.'; end if;
end;
$$;

create function public.create_menu_item_with_stock(
  category bigint, item_name text, item_description text, item_price numeric, visible boolean,
  stock_unit text, opening_quantity numeric, menu_photo text,
  paused boolean, spice text, allergens text
) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.create_menu_item_with_stock(category,item_name,item_description,item_price,visible,
    stock_unit,opening_quantity,menu_photo);
  update public.menu_items set ordering_paused = paused, spice_level = spice, allergen_notes = trim(allergens)
  where public.stock_item_match_key(name) = public.stock_item_match_key(item_name);
end;
$$;

create function public.check_table_order_availability()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  unavailable text;
begin
  perform m.id from public.menu_items m
  join jsonb_to_recordset(new.items) as item(id bigint) on item.id = m.id
  order by m.id for share of m;

  select m.name into unavailable from public.menu_items m
  join jsonb_to_recordset(new.items) as item(id bigint,price numeric) on item.id = m.id
  where not m.available or m.ordering_paused or m.price <> item.price
  order by m.id limit 1;
  if found then raise exception '% is unavailable for ordering. Refresh the menu and review your order.', unavailable; end if;

  perform i.id from public.inventory i
  where exists (
    select 1 from public.menu_stock_links l
    join jsonb_to_recordset(new.items) as item(id bigint) on item.id = l.menu_item_id
    where l.inventory_id = i.id
  ) order by i.id for share;

  select string_agg(distinct item.name, ', ' order by item.name) into unavailable
  from jsonb_to_recordset(new.items) as item(id bigint,name text)
  join public.menu_stock_links l on l.menu_item_id = item.id
  where l.inventory_id in (
    select links.inventory_id from public.menu_stock_links links
    join jsonb_to_recordset(new.items) as ordered(id bigint,quantity integer) on ordered.id = links.menu_item_id
    join public.inventory i on i.id = links.inventory_id
    group by links.inventory_id,i.quantity,i.archived_at
    having i.archived_at is not null or sum(links.units_per_sale * ordered.quantity) > i.quantity
  );
  if unavailable is not null then
    raise exception 'There is insufficient stock for %. Reduce quantities or ask a member of staff.', unavailable;
  end if;
  return new;
end;
$$;

create trigger table_order_available before insert on public.table_orders
for each row execute function public.check_table_order_availability();

create table public.table_bill_requests (
  id bigint generated always as identity primary key,
  table_id bigint not null references public.dining_tables(id),
  requested_at timestamptz not null default now(),
  handled_at timestamptz,
  handled_by uuid references public.staff_profiles(id)
);
create unique index table_bill_one_open on public.table_bill_requests(table_id) where handled_at is null;
alter table public.table_bill_requests enable row level security;
revoke all on public.table_bill_requests from public, anon, authenticated;
grant select (id,table_id,requested_at,handled_at) on public.table_bill_requests to authenticated;
create policy table_bill_staff_read on public.table_bill_requests for select to authenticated
using (public.staff_role() in ('admin','manager','cashier','server','staff'));

create function public.request_table_bill(table_token uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  dining_id bigint;
begin
  select id into dining_id from public.dining_tables where scan_token = table_token and active for share;
  if not found then raise exception 'This table code is unavailable. Please ask a member of staff for the bill.'; end if;
  insert into public.table_bill_requests(table_id) values (dining_id)
  on conflict (table_id) where handled_at is null do nothing;
end;
$$;

create function public.handle_table_bill(bill_id bigint)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role(),'') not in ('admin','manager','cashier','server','staff') then
    raise exception 'Bill request access required.';
  end if;
  update public.table_bill_requests set handled_at = now(),handled_by = auth.uid()
  where id = bill_id and handled_at is null;
end;
$$;

create function public.shift_close_summary(business_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role(),'') not in ('admin','manager') then
    raise exception 'Manager or administrator access required.';
  end if;
  return jsonb_build_object(
    'payments', coalesce((
      select jsonb_object_agg(payment,amount) from (
        select payment,sum(amount) as amount from public.sales
        where sale_date = business_day and not voided group by payment
      ) totals
    ),'{}'::jsonb),
    'voids',(select count(*) from public.sales where sale_date = business_day and voided),
    'losses',(select count(*) from public.stock_movements where loss_key is not null
      and created_at >= (business_day::timestamp at time zone 'Africa/Lagos')
      and created_at < ((business_day + 1)::timestamp at time zone 'Africa/Lagos')),
    'recent_losses',coalesce((
      select jsonb_agg(to_jsonb(loss) order by loss.created_at desc,loss.id desc)
      from (
        select m.id,i.name,i.unit,-m.delta as quantity,m.reason,m.created_at
        from public.stock_movements m join public.inventory i on i.id = m.item_id
        where m.loss_key is not null
          and m.created_at >= (business_day::timestamp at time zone 'Africa/Lagos')
          and m.created_at < ((business_day + 1)::timestamp at time zone 'Africa/Lagos')
        order by m.created_at desc,m.id desc limit 10
      ) loss
    ),'[]'::jsonb),
    'orders',(select count(*) from public.table_orders where status in ('pending','accepted')),
    'bills',(select count(*) from public.table_bill_requests where handled_at is null)
  );
end;
$$;

revoke all on function public.menu_order_states(),public.set_menu_ordering_pause(bigint,boolean),
  public.create_menu_item_with_stock(bigint,text,text,numeric,boolean,text,numeric,text,boolean,text,text),
  public.check_table_order_availability(),public.request_table_bill(uuid),public.handle_table_bill(bigint),
  public.shift_close_summary(date) from public, anon, authenticated;
grant execute on function public.menu_order_states(),public.request_table_bill(uuid) to anon, authenticated;
grant execute on function public.set_menu_ordering_pause(bigint,boolean),
  public.create_menu_item_with_stock(bigint,text,text,numeric,boolean,text,numeric,text,boolean,text,text),
  public.handle_table_bill(bigint),public.shift_close_summary(date) to authenticated;

commit;
