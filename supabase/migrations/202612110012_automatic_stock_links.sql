begin;

create function public.stock_item_match_key(label text) returns text
language sql immutable strict set search_path = '' as $$
  select trim(regexp_replace(lower(label), '[^[:alnum:]]+', ' ', 'g'))
$$;

create function public.stock_item_menu_key(label text, unit_label text) returns text
language sql immutable strict set search_path = '' as $$
  select case
    when lower(trim(unit_label)) in ('portion','portions') then
      regexp_replace(public.stock_item_match_key(label), ' portions?$', '')
    when lower(trim(unit_label)) in (
      'bottle','bottles','can','cans','pack','packs','packet','packets',
      'plate','plates','piece','pieces','pc','pcs','unit','units','item','items',
      'serving','servings','each'
    ) then public.stock_item_match_key(label)
  end
$$;

create function public.link_matching_menu_stock(menu_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  item_key text;
  matching_stock bigint;
  match_count bigint;
begin
  select public.stock_item_match_key(name) into item_key from public.menu_items where id = menu_id for update;
  if item_key is null or item_key = '' or exists (
    select 1 from public.menu_stock_links where menu_item_id = menu_id
  ) then return; end if;
  if (select count(*) from public.menu_items where public.stock_item_match_key(name) = item_key) <> 1 then
    return;
  end if;
  select min(id), count(*) into matching_stock, match_count from public.inventory
    where archived_at is null and public.stock_item_menu_key(name,unit) = item_key;
  if match_count = 1 then
    insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
    values(menu_id,matching_stock,1) on conflict do nothing;
  end if;
end;
$$;

create function public.link_stock_on_inventory_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare matching_menu bigint;
begin
  if new.archived_at is null then
    select id into matching_menu from public.menu_items
    where public.stock_item_match_key(name) = public.stock_item_menu_key(new.name,new.unit);
    if found then perform public.link_matching_menu_stock(matching_menu); end if;
  end if;
  return new;
end;
$$;

create function public.link_stock_on_menu_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.link_matching_menu_stock(new.id);
  return new;
end;
$$;

create trigger link_stock_on_inventory_change
after insert or update of name, unit, archived_at on public.inventory
for each row execute function public.link_stock_on_inventory_change();
create trigger link_stock_on_menu_change
after insert or update of name on public.menu_items
for each row execute function public.link_stock_on_menu_change();

create function public.create_inventory_stock(item_name text, item_unit text, opening_quantity numeric, image_path text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare stock_id bigint;
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  if opening_quantity is null or opening_quantity < 0 or opening_quantity > 999999999.999
    or opening_quantity <> round(opening_quantity,3) then
    raise exception 'Enter an opening quantity of zero or more, with up to three decimal places.';
  end if;
  perform public.save_inventory_item(null,item_name,item_unit,image_path,false);
  select id into stock_id from public.inventory where name = trim(item_name);
  if opening_quantity > 0 then
    perform public.adjust_stock(stock_id,opening_quantity,'Opening stock');
  end if;
  return jsonb_build_object('linked',coalesce((
    select jsonb_agg(m.name order by m.name) from public.menu_stock_links l join public.menu_items m on m.id = l.menu_item_id
    where l.inventory_id = stock_id
  ),'[]'::jsonb));
end;
$$;

do $$
declare candidate bigint;
begin
  for candidate in select id from public.menu_items order by id loop
    perform public.link_matching_menu_stock(candidate);
  end loop;
end;
$$;

revoke all on function public.stock_item_match_key(text), public.stock_item_menu_key(text,text),
  public.link_matching_menu_stock(bigint), public.link_stock_on_inventory_change(), public.link_stock_on_menu_change(),
  public.create_inventory_stock(text,text,numeric,text) from public, anon, authenticated;
grant execute on function public.create_inventory_stock(text,text,numeric,text) to authenticated;

commit;
