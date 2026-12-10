begin;

create table public.homepage_display (
  id smallint primary key default 1 check (id = 1),
  announcements text[] not null default '{}'
    check (cardinality(announcements) <= 10 and array_position(announcements, null) is null
      and length(array_to_string(announcements, '')) <= 1400),
  ticker_enabled boolean not null default false,
  ticker_direction text not null default 'left' check (ticker_direction in ('left','right')),
  feature_enabled boolean not null default false,
  feature_title text not null default '' check (length(feature_title) <= 90),
  feature_text text not null default '' check (length(feature_text) <= 500),
  feature_theme text not null default 'teal' check (feature_theme in ('teal','cream','gold','sage')),
  feature_layout text not null default 'image-right' check (feature_layout in ('image-left','image-right')),
  feature_image text check (feature_image ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$'),
  feature_alt text not null default '' check (length(feature_alt) <= 160),
  feature_link text not null default '' check (feature_link in ('','/#book','/menu','/games','/visit')),
  check (not feature_enabled or length(trim(feature_title)) > 0)
);

insert into public.homepage_display default values;
alter table public.homepage_display enable row level security;
revoke all on public.homepage_display from anon, authenticated;
grant select on public.homepage_display to authenticated;
create function public.read_homepage_display() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'ticker_enabled', ticker_enabled,
    'announcements', case when ticker_enabled then announcements else '{}'::text[] end,
    'ticker_direction', ticker_direction,
    'feature_enabled', feature_enabled
  ) || case when feature_enabled then jsonb_build_object(
    'feature_title', feature_title, 'feature_text', feature_text,
    'feature_theme', feature_theme, 'feature_layout', feature_layout,
    'feature_image', feature_image, 'feature_alt', feature_alt, 'feature_link', feature_link
  ) else '{}'::jsonb end
  from public.homepage_display where id = 1;
$$;
revoke all on function public.read_homepage_display() from public, anon, authenticated;
grant execute on function public.read_homepage_display() to anon, authenticated;
grant update (announcements,ticker_enabled,ticker_direction,feature_enabled,feature_title,feature_text,
  feature_theme,feature_layout,feature_image,feature_alt,feature_link) on public.homepage_display to authenticated;
create policy read_homepage_display on public.homepage_display for select to authenticated using (public.staff_role() = 'admin');
create policy edit_homepage_display on public.homepage_display for update to authenticated
  using (public.staff_role() = 'admin') with check (public.staff_role() = 'admin');
create trigger audit_homepage_display after update on public.homepage_display
  for each row execute function public.write_audit();

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('homepage-media','homepage-media',true,3145728,array['image/jpeg','image/png','image/webp']);

create policy upload_homepage_media on storage.objects for insert to authenticated
  with check (bucket_id = 'homepage-media' and public.staff_role() = 'admin'
    and name ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$');

commit;
