begin;

alter table public.homepage_hero_slides
  drop constraint homepage_hero_slides_image_path_check,
  add constraint homepage_hero_slides_image_path_check check (
    image_path in ('cocktail.webp','table-spread.webp','lounge-evening.webp','snooker-room.webp',
      'hero-suya.jpg','hero-mocktail.jpg')
    or image_path ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$'
  );

insert into public.homepage_hero_slides(image_path, sort_order) values
  ('hero-suya.jpg',50), ('hero-mocktail.jpg',60);

commit;
