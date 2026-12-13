begin;

create or replace function public.create_menu_item_with_stock(
  category bigint, item_name text, item_description text, item_price numeric, visible boolean,
  stock_unit text, opening_quantity numeric, menu_photo text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  menu_id bigint;
  item_key text := public.stock_item_match_key(item_name);
  stock public.inventory%rowtype;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' and role in ('admin','manager') for share;
  if not found then raise exception 'Manager or administrator access required.'; end if;
  if item_key is null or item_key = '' or public.stock_item_menu_key(item_name,stock_unit) is null then
    raise exception 'Enter an item name and choose a countable stock unit.';
  end if;
  if item_price is null or item_price < 0 or item_price > 9999999999.99 or item_price <> round(item_price,2) then
    raise exception 'Enter a valid menu price.';
  end if;
  if opening_quantity is null or opening_quantity < 0 or opening_quantity > 999999999.999
    or opening_quantity <> round(opening_quantity,3) then
    raise exception 'Enter a valid opening quantity.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('menu-stock:' || item_key,0));
  if exists (select 1 from public.menu_items where public.stock_item_match_key(name) = item_key) then
    raise exception 'A menu item with this name already exists. Edit it or choose a distinct name.';
  end if;

  -- The menu trigger links an existing unambiguous stock item, if present.
  insert into public.menu_items(category_id,name,description,price,available,photo_path)
  values(category,trim(item_name),coalesce(item_description,''),item_price,visible,menu_photo)
  returning id into menu_id;
  select i.* into stock from public.menu_stock_links l join public.inventory i on i.id = l.inventory_id
  where l.menu_item_id = menu_id;
  if found then
    if opening_quantity <> 0 then
      raise exception 'Matching stock already exists. Enter zero to reuse its balance, or adjust stock in Inventory.';
    end if;
    return;
  end if;

  if exists (select 1 from public.inventory i where i.archived_at is null and
    (public.stock_item_match_key(i.name) = item_key or public.stock_item_menu_key(i.name,i.unit) = item_key)) then
    raise exception 'Matching inventory needs review. Check its name and unit in Inventory before adding this menu item.';
  end if;
  perform public.create_inventory_stock(trim(item_name),trim(stock_unit),opening_quantity);
  select i.* into strict stock from public.inventory i where i.name = trim(item_name);
  insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
  values(menu_id,stock.id,1)
  on conflict do nothing;
end;
$$;

alter policy categories_admin on public.menu_categories
  with check (public.staff_role() in ('admin','manager'));

alter policy items_public on public.menu_items
  using (available or public.staff_role() in ('admin','manager'));

alter policy upload_menu_media on storage.objects
  with check (bucket_id = 'menu-media' and public.staff_role() in ('admin','manager')
    and name ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$');

commit;
