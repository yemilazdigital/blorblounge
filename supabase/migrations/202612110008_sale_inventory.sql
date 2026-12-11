begin;

create table public.menu_stock_links (
  menu_item_id bigint primary key references public.menu_items(id) on delete cascade,
  inventory_id bigint not null references public.inventory(id),
  units_per_sale numeric(12,3) not null check (units_per_sale > 0)
);

alter table public.menu_stock_links enable row level security;
revoke all on public.menu_stock_links from public, anon, authenticated;
grant select on public.menu_stock_links to authenticated;
create policy menu_stock_links_read on public.menu_stock_links for select to authenticated
  using (public.staff_role() in ('admin','manager'));

alter table public.sale_items
  add column inventory_id bigint references public.inventory(id),
  add column stock_quantity numeric check (stock_quantity > 0),
  add constraint sale_item_stock_snapshot check ((inventory_id is null) = (stock_quantity is null));

create function public.set_menu_stock_link(menu_id bigint, stock_id bigint, units numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager') for share;
  if not found then raise exception 'Manager access required.'; end if;

  -- Sales hold a shared lock on menu rows while they capture the stock mapping.
  perform 1 from public.menu_items where id = menu_id for update;
  if not found then raise exception 'Choose an existing menu item.'; end if;
  if stock_id is null then
    delete from public.menu_stock_links where menu_item_id = menu_id;
    return;
  end if;
  if units is null or units <= 0 or units > 999999999.999 or units <> round(units,3) then
    raise exception 'Enter a positive stock quantity with up to three decimal places.';
  end if;
  insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
  values(menu_id,stock_id,units)
  on conflict (menu_item_id) do update
    set inventory_id = excluded.inventory_id, units_per_sale = excluded.units_per_sale;
end;
$$;

create function public.snapshot_sale_item_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  select inventory_id, units_per_sale * new.quantity into new.inventory_id, new.stock_quantity
  from public.menu_stock_links where menu_item_id = new.menu_item_id;
  return new;
end;
$$;
create trigger snapshot_sale_item_stock before insert on public.sale_items
for each row execute function public.snapshot_sale_item_stock();

create function public.deduct_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  movement record;
  new_balance numeric;
begin
  -- Group lines that use the same inventory item and lock stock in ID order.
  for movement in
    select inventory_id, sale_id, sum(stock_quantity) as quantity from inserted_sale_items
    where inventory_id is not null group by inventory_id, sale_id order by inventory_id, sale_id
  loop
    update public.inventory set quantity = quantity - movement.quantity
    where id = movement.inventory_id and quantity >= movement.quantity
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
create trigger deduct_sale_stock after insert on public.sale_items
referencing new table as inserted_sale_items for each statement execute function public.deduct_sale_stock();

create function public.restore_voided_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  movement record;
  new_balance numeric;
begin
  for movement in
    select inventory_id, sum(stock_quantity) as quantity from public.sale_items
    where sale_id = new.id and inventory_id is not null group by inventory_id order by inventory_id
  loop
    update public.inventory set quantity = quantity + movement.quantity where id = movement.inventory_id
    returning quantity into new_balance;
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(movement.inventory_id,movement.quantity,new_balance,'Voided sale ' || new.id,auth.uid());
  end loop;
  return new;
end;
$$;
create trigger restore_voided_sale_stock after update of voided on public.sales
for each row when (not old.voided and new.voided) execute function public.restore_voided_sale_stock();

revoke all on function public.set_menu_stock_link(bigint,bigint,numeric), public.snapshot_sale_item_stock(),
  public.deduct_sale_stock(), public.restore_voided_sale_stock() from public, anon, authenticated;
grant execute on function public.set_menu_stock_link(bigint,bigint,numeric) to authenticated;

commit;
