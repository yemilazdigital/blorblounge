begin;

-- Publish the identifiers of frequently ordered public menu items only.
-- Payment amounts, customer details and individual sales remain private.
create function public.homepage_popular_menu_items()
returns table(menu_item_id bigint)
language sql stable security definer set search_path='' as $$
  select i.menu_item_id
  from public.sale_items i
  join public.sales s on s.id=i.sale_id
  join public.menu_items m on m.id=i.menu_item_id
  join public.menu_categories c on c.id=m.category_id
  where not s.voided and s.sale_date >= (now() at time zone 'Africa/Lagos')::date-29
    and s.sale_date <= (now() at time zone 'Africa/Lagos')::date
    and m.available and not m.ordering_paused and c.menu_group in ('food','drinks')
  group by i.menu_item_id
  order by sum(i.quantity) desc,i.menu_item_id
  limit 12
$$;
revoke all on function public.homepage_popular_menu_items() from public,anon,authenticated;
grant execute on function public.homepage_popular_menu_items() to anon,authenticated;
commit;
