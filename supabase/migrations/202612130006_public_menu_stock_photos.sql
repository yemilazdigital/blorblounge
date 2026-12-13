begin;

-- Publish only photos of a visible menu item and its single matching stock product.
-- Compare upload times so a later edit from either editor can take effect.
create function public.public_menu_stock_photos(menu_id bigint default null)
returns table (id bigint, photo_path text)
language sql stable security definer set search_path = '' as $$
  select m.id, i.photo_path
  from public.menu_items m
  join public.menu_stock_links link on link.menu_item_id = m.id and link.units_per_sale = 1
  join public.inventory i on i.id = link.inventory_id and i.archived_at is null
  join storage.objects stock_photo on stock_photo.bucket_id = 'inventory-media' and stock_photo.name = i.photo_path
  left join storage.objects menu_photo on menu_photo.bucket_id = 'menu-media' and menu_photo.name = m.photo_path
  where m.available and (menu_id is null or m.id = menu_id)
    and public.stock_item_menu_key(i.name,i.unit) = public.stock_item_match_key(m.name)
    and not exists (select 1 from public.menu_stock_links other
      where other.menu_item_id = m.id and other.inventory_id <> i.id)
    and (menu_photo.id is null or stock_photo.created_at > menu_photo.created_at)
$$;

revoke all on function public.public_menu_stock_photos(bigint) from public, anon, authenticated;
grant execute on function public.public_menu_stock_photos(bigint) to anon, authenticated;

commit;
