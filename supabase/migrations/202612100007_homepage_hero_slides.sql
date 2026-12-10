begin;

create table public.homepage_hero_slides (
  id integer generated always as identity primary key,
  image_path text not null check (
    image_path in ('cocktail.webp','table-spread.webp','lounge-evening.webp','snooker-room.webp')
    or image_path ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$'
  ),
  sort_order integer not null default 50 check (sort_order between 1 and 9999),
  published boolean not null default true
);

insert into public.homepage_hero_slides(image_path, sort_order) values
  ('cocktail.webp',10), ('table-spread.webp',20), ('lounge-evening.webp',30), ('snooker-room.webp',40);

alter table public.homepage_hero_slides enable row level security;
revoke all on public.homepage_hero_slides from anon, authenticated;
grant select on public.homepage_hero_slides to anon, authenticated;
grant insert (image_path, sort_order, published), update (image_path, sort_order, published)
  on public.homepage_hero_slides to authenticated;
create policy read_homepage_hero_slides on public.homepage_hero_slides for select to anon, authenticated
  using (published or public.staff_role() = 'admin');
create policy create_homepage_hero_slides on public.homepage_hero_slides for insert to authenticated
  with check (public.staff_role() = 'admin');
create policy edit_homepage_hero_slides on public.homepage_hero_slides for update to authenticated
  using (public.staff_role() = 'admin') with check (public.staff_role() = 'admin');
create trigger audit_homepage_hero_slides after insert or update on public.homepage_hero_slides
  for each row execute function public.write_audit();

commit;
