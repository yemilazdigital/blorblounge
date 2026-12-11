begin;

alter table public.menu_stock_links drop constraint menu_stock_links_pkey;
alter table public.menu_stock_links add primary key (menu_item_id, inventory_id);
create index menu_stock_links_inventory on public.menu_stock_links(inventory_id);

create table public.sale_stock_components (
  sale_id uuid not null,
  menu_item_id bigint not null,
  inventory_id bigint not null references public.inventory(id),
  quantity numeric not null check (quantity > 0),
  primary key (sale_id, menu_item_id, inventory_id),
  foreign key (sale_id, menu_item_id) references public.sale_items(sale_id, menu_item_id)
);
alter table public.sale_stock_components enable row level security;
revoke all on public.sale_stock_components from public, anon, authenticated;

create or replace function public.set_menu_stock_link(menu_id bigint, stock_id bigint, units numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager') for share;
  if not found then raise exception 'Manager access required.'; end if;
  perform 1 from public.menu_items where id = menu_id for update;
  if not found then raise exception 'Choose an existing menu item.'; end if;
  if stock_id is null or units is null then
    delete from public.menu_stock_links where menu_item_id = menu_id
      and (stock_id is null or inventory_id = stock_id);
    return;
  end if;
  if units <= 0 or units > 999999999.999 or units <> round(units,3) then
    raise exception 'Enter a positive stock quantity with up to three decimal places.';
  end if;
  insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
  values(menu_id,stock_id,units)
  on conflict (menu_item_id,inventory_id) do update set units_per_sale = excluded.units_per_sale;
end;
$$;

-- New sales save a recipe snapshot, while existing rows retain their original single-item snapshot.
drop trigger snapshot_sale_item_stock on public.sale_items;
drop function public.snapshot_sale_item_stock();

create or replace function public.deduct_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  missing_name text;
  movement record;
  new_balance numeric;
begin
  select i.item_name into missing_name from inserted_sale_items i
  where not exists (select 1 from public.menu_stock_links l where l.menu_item_id = i.menu_item_id)
  order by i.menu_item_id limit 1;
  if found then
    raise exception 'No stock recipe for %. Ask a manager to link it in Inventory.', missing_name;
  end if;

  insert into public.sale_stock_components(sale_id,menu_item_id,inventory_id,quantity)
  select i.sale_id,i.menu_item_id,l.inventory_id,l.units_per_sale * i.quantity
  from inserted_sale_items i join public.menu_stock_links l using (menu_item_id);
  -- Aggregate ingredients shared across menu lines and update stock in a consistent order.
  for movement in
    select c.inventory_id,c.sale_id,sum(c.quantity) as quantity
    from public.sale_stock_components c
    join inserted_sale_items i using (sale_id,menu_item_id)
    group by c.inventory_id,c.sale_id order by c.inventory_id,c.sale_id
  loop
    update public.inventory set quantity = quantity - movement.quantity
    where id = movement.inventory_id and archived_at is null and quantity >= movement.quantity
    returning quantity into new_balance;
    if not found then
      raise exception 'Insufficient stock for %. No sale was saved.',
        (select name from public.inventory where id = movement.inventory_id);
    end if;
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(movement.inventory_id,-movement.quantity,new_balance,'Sale ' || movement.sale_id,auth.uid());
  end loop;
  return null;
end;
$$;

create or replace function public.restore_voided_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare movement record; new_balance numeric;
begin
  for movement in
    select inventory_id,sum(quantity) as quantity
    from (
      select inventory_id,quantity from public.sale_stock_components where sale_id = new.id
      union all
      select inventory_id,stock_quantity from public.sale_items
      where sale_id = new.id and inventory_id is not null
    ) amounts
    group by inventory_id order by inventory_id
  loop
    update public.inventory set quantity = quantity + movement.quantity where id = movement.inventory_id
    returning quantity into new_balance;
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(movement.inventory_id,movement.quantity,new_balance,'Voided sale ' || new.id,auth.uid());
  end loop;
  return new;
end;
$$;

-- New sales enter through the itemised RPC so the sale, recipe and stock update commit together.
revoke insert (id,waitress_id,amount,payment,sale_date,notes) on public.sales from authenticated;

create function public.sale_ready_menu_items() returns table(menu_item_id bigint)
language sql stable security definer set search_path = '' as $$
  select distinct l.menu_item_id from public.menu_stock_links l
  join public.menu_items m on m.id = l.menu_item_id
  where m.available and public.staff_role() in ('admin','manager','cashier','staff')
$$;
revoke all on function public.sale_ready_menu_items() from public, anon, authenticated;
grant execute on function public.sale_ready_menu_items() to authenticated;

commit;
