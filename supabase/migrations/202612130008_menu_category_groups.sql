begin;

alter table public.menu_categories
  add column menu_group text not null default 'food' check (menu_group in ('food','drinks')),
  add column merged_into bigint references public.menu_categories(id) check (merged_into <> id);

grant insert (menu_group) on public.menu_categories to authenticated;

update public.menu_categories
set menu_group = 'drinks'
where lower(trim(name)) in ('soft drinks','juice','water','cocktails','beer & wine','spirits','soft drinks, juice & water');

insert into public.menu_categories (name,menu_group)
values ('Small Bites & Starters','food'), ('Soups & Swallows','food'), ('Soft Drinks, Juice & Water','drinks')
on conflict (name) do update set menu_group = excluded.menu_group;

-- Keep the previous category IDs so existing category links can still be resolved.
update public.menu_categories as old_category
set merged_into = new_category.id
from (values
  ('fast chop','Small Bites & Starters'),
  ('soups','Soups & Swallows'),
  ('swallow foods','Soups & Swallows'),
  ('soft drinks','Soft Drinks, Juice & Water'),
  ('juice','Soft Drinks, Juice & Water'),
  ('water','Soft Drinks, Juice & Water')
) as merge(old_name,new_name)
join public.menu_categories as new_category on new_category.name = merge.new_name
where lower(trim(old_category.name)) = merge.old_name;

create function public.resolve_menu_item_category() returns trigger
language plpgsql set search_path = '' as $$
begin
  select coalesce(category.merged_into, category.id) into new.category_id
  from public.menu_categories as category
  where category.id = new.category_id;
  return new;
end;
$$;

revoke all on function public.resolve_menu_item_category() from public, anon, authenticated;
create trigger resolve_menu_item_category
before insert or update of category_id on public.menu_items
for each row execute function public.resolve_menu_item_category();

update public.menu_items as item
set category_id = category.merged_into
from public.menu_categories as category
where item.category_id = category.id and category.merged_into is not null;

commit;
