begin;

create function public.is_public_menu_stock_photo(object_name text) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.public_menu_stock_photos() photo
    where photo.photo_path = object_name
  )
$$;

revoke all on function public.is_public_menu_stock_photo(text) from public, anon, authenticated;
grant execute on function public.is_public_menu_stock_photo(text) to anon;

create policy "Guests can sign current menu photos" on storage.objects
for select to anon using (
  bucket_id = 'inventory-media'
  and storage.allow_any_operation(array['storage.object.sign_many'])
  and public.is_public_menu_stock_photo(name)
);

commit;
