begin;

create table public.gallery_photos (
  slot smallint primary key check (slot between 1 and 20),
  image_path text not null unique check (image_path ~ '^[0-9a-f-]{36}\.webp$'),
  description text not null check (length(trim(description)) between 1 and 160),
  created_at timestamptz not null default now()
);

alter table public.gallery_photos enable row level security;
revoke all on public.gallery_photos from anon, authenticated;
grant select on public.gallery_photos to anon, authenticated;
grant delete on public.gallery_photos to authenticated;
create policy read_gallery on public.gallery_photos for select to anon, authenticated using (true);
create policy remove_gallery_photo on public.gallery_photos for delete to authenticated
  using (public.staff_role() in ('admin','manager'));

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('gallery-media','gallery-media',true,400000,array['image/webp']);

create policy upload_gallery_media on storage.objects for insert to authenticated
  with check (bucket_id = 'gallery-media' and public.staff_role() in ('admin','manager')
    and name ~ '^[0-9a-f-]{36}\.webp$');
create policy list_gallery_media on storage.objects for select to authenticated
  using (bucket_id = 'gallery-media' and public.staff_role() in ('admin','manager'));
create policy clean_up_gallery_media on storage.objects for delete to authenticated
  using (bucket_id = 'gallery-media' and public.staff_role() in ('admin','manager')
    and not exists (select 1 from public.gallery_photos where image_path = name));

create function public.add_gallery_photo(photo_path text, photo_description text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  open_slot smallint;
begin
  if coalesce(public.staff_role(), '') not in ('admin','manager') then
    raise exception 'Only admins and managers can upload gallery photos.';
  end if;
  -- Serialize slot assignment so concurrent uploads cannot overfill the gallery.
  lock table public.gallery_photos in share row exclusive mode;
  if exists (select 1 from public.gallery_photos where image_path = photo_path) then
    return;
  end if;
  select candidate into open_slot
  from generate_series(1,20) as candidate
  where not exists (select 1 from public.gallery_photos where slot = candidate)
  order by candidate limit 1;
  if open_slot is null then
    raise exception 'The gallery is full. Remove a photo before adding another.';
  end if;
  if not exists (select 1 from storage.objects where bucket_id = 'gallery-media' and name = photo_path
    and owner_id = auth.uid()::text) then
    raise exception 'The uploaded image could not be found.';
  end if;
  insert into public.gallery_photos(slot,image_path,description)
  values (open_slot,photo_path,trim(photo_description));
end;
$$;
revoke all on function public.add_gallery_photo(text,text) from public, anon, authenticated;
grant execute on function public.add_gallery_photo(text,text) to authenticated;

commit;
