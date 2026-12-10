begin;

alter table public.menu_items add column photo_path text
  check (photo_path ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$');
grant insert (photo_path), update (photo_path) on public.menu_items to authenticated;

insert into storage.buckets (id,name,public,file_size_limit,allowed_mime_types)
values ('menu-media','menu-media',true,3145728,array['image/jpeg','image/png','image/webp']);

create policy upload_menu_media on storage.objects for insert to authenticated
  with check (bucket_id = 'menu-media' and public.staff_role() = 'admin'
    and name ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$');

commit;
