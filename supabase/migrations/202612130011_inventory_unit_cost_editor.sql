begin;

create table public.inventory_unit_costs (
  item_id bigint primary key references public.inventory(id) on delete cascade,
  stock_unit text not null,
  unit_cost numeric(12,2) not null check (unit_cost >= 0),
  set_by uuid not null references public.staff_profiles(id),
  set_at timestamptz not null default clock_timestamp()
);
alter table public.inventory_unit_costs enable row level security;
revoke all on public.inventory_unit_costs from public, anon, authenticated;

create function public.resolve_inventory_unit_cost(product_id bigint, product_unit text)
returns numeric language sql stable set search_path = '' as $$
  select coalesce(
    (select c.unit_cost from public.inventory_unit_costs c
      where c.item_id = product_id and c.stock_unit = product_unit),
    (select case when p.stock_unit = product_unit then p.unit_cost end
      from public.inventory_purchases p where p.item_id = product_id order by p.movement_id desc limit 1)
  )
$$;

create function public.set_inventory_unit_cost(product_id bigint, price numeric, expected_unit text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  product_unit text;
begin
  if coalesce(public.staff_role_for('inventory_purchases'),'') not in ('admin','manager') then
    raise exception 'Inventory purchase costs access required.';
  end if;
  if price is null or price < 0 or price > 9999999999.99 or price <> round(price,2) then
    raise exception 'Enter a cost price of zero or more with up to two decimal places.';
  end if;
  select unit into product_unit from public.inventory where id = product_id and archived_at is null for update;
  if not found then raise exception 'Choose an active stock item.'; end if;
  if regexp_replace(lower(trim(expected_unit)), 's$', '') is distinct from
    regexp_replace(lower(trim(product_unit)), 's$', '') then
    raise exception 'Matching stock uses %. Select that stock unit before saving its cost.', product_unit;
  end if;
  insert into public.inventory_unit_costs (item_id,stock_unit,unit_cost,set_by)
  values (product_id,product_unit,price,auth.uid())
  on conflict (item_id) do update
  set stock_unit = excluded.stock_unit, unit_cost = excluded.unit_cost,
    set_by = excluded.set_by, set_at = clock_timestamp();
end;
$$;

-- A newly recorded supplier purchase becomes the current cost for future sales.
create function public.use_purchase_unit_cost() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.inventory_unit_costs where item_id = new.item_id;
  return new;
end;
$$;
create trigger use_purchase_unit_cost after insert on public.inventory_purchases
for each row execute function public.use_purchase_unit_cost();

create or replace function public.snapshot_inventory_cost(movement bigint, product_id bigint, sale uuid default null)
returns void language sql volatile security definer set search_path = '' as $$
  insert into public.inventory_cost_snapshots (movement_id,sale_id,unit_cost,item_name,stock_unit)
  select movement,sale,public.resolve_inventory_unit_cost(stock.id,stock.unit),stock.name,stock.unit
  from public.inventory stock where stock.id = product_id
$$;

create function public.staff_inventory_unit_costs()
returns table (item_id bigint, unit_cost numeric)
language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('inventory_purchases'),'') not in ('admin','manager')
    or coalesce(public.staff_role_for('stock'),'') not in ('admin','manager') then
    raise exception 'Inventory purchase and stock management access required.';
  end if;
  return query select i.id,public.resolve_inventory_unit_cost(i.id,i.unit)
  from public.inventory i where i.archived_at is null;
end;
$$;

create function public.create_inventory_stock_with_cost(item_name text, item_unit text, opening_quantity numeric,
  image_path text, cost_price numeric)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  result jsonb;
  product_id bigint;
begin
  result := public.create_inventory_stock(item_name,item_unit,opening_quantity,image_path);
  select id into product_id from public.inventory where name = trim(item_name);
  perform public.set_inventory_unit_cost(product_id,cost_price,item_unit);
  return result;
end;
$$;

create function public.save_inventory_item_with_cost(item bigint, item_name text, item_unit text,
  image_path text, remove_photo boolean, cost_price numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.save_inventory_item(item,item_name,item_unit,image_path,remove_photo);
  perform public.set_inventory_unit_cost(item,cost_price,item_unit);
end;
$$;

create function public.create_menu_item_with_stock_cost(
  category bigint, item_name text, item_description text, item_price numeric, visible boolean,
  stock_unit text, opening_quantity numeric, menu_photo text, paused boolean, spice text, allergens text,
  cost_price numeric
) returns void language plpgsql security definer set search_path = '' as $$
declare
  product_id bigint;
begin
  perform public.create_menu_item_with_stock(category,item_name,item_description,item_price,visible,
    stock_unit,opening_quantity,menu_photo,paused,spice,allergens);
  select l.inventory_id into strict product_id from public.menu_items m
  join public.menu_stock_links l on l.menu_item_id = m.id
  where public.stock_item_match_key(m.name) = public.stock_item_match_key(item_name);
  perform public.set_inventory_unit_cost(product_id,cost_price,stock_unit);
end;
$$;

revoke all on function public.resolve_inventory_unit_cost(bigint,text), public.set_inventory_unit_cost(bigint,numeric,text),
  public.use_purchase_unit_cost(), public.staff_inventory_unit_costs(),
  public.create_inventory_stock_with_cost(text,text,numeric,text,numeric),
  public.save_inventory_item_with_cost(bigint,text,text,text,boolean,numeric),
  public.create_menu_item_with_stock_cost(bigint,text,text,numeric,boolean,text,numeric,text,boolean,text,text,numeric)
  from public, anon, authenticated;
grant execute on function public.staff_inventory_unit_costs(),
  public.create_inventory_stock_with_cost(text,text,numeric,text,numeric),
  public.save_inventory_item_with_cost(bigint,text,text,text,boolean,numeric),
  public.create_menu_item_with_stock_cost(bigint,text,text,numeric,boolean,text,numeric,text,boolean,text,text,numeric)
  to authenticated;

commit;
