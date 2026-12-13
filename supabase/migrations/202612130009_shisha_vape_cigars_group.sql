begin;

alter table public.menu_categories
  drop constraint menu_categories_menu_group_check,
  add constraint menu_categories_menu_group_check
    check (menu_group in ('food','drinks','shisha-vape-cigars'));

update public.menu_categories
set menu_group = 'shisha-vape-cigars'
where lower(trim(name)) in ('shisha','vape','cigars');

insert into public.menu_categories (name,menu_group)
select subcategory.name, 'shisha-vape-cigars'
from (values ('Shisha'),('Vape'),('Cigars')) as subcategory(name)
where not exists (
  select 1 from public.menu_categories existing
  where lower(trim(existing.name)) = lower(subcategory.name) and existing.merged_into is null
);

commit;
