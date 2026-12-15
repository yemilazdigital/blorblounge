begin;

-- Keep the department on new transactions even if the menu changes later.
alter table public.sale_items add column kitchen_food boolean not null default false;
alter table public.table_orders add column kitchen_items jsonb not null default '[]'::jsonb;

create function public.kitchen_is_food(item bigint) returns boolean
language sql stable set search_path = '' as $$
  select exists(select 1 from public.menu_items m join public.menu_categories c on c.id=m.category_id
    where m.id=item and c.menu_group='food')
$$;

create function public.kitchen_food_lines(lines jsonb) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(line.value order by line.ordinality),'[]'::jsonb)
  from jsonb_array_elements(lines) with ordinality as line(value,ordinality)
  where public.kitchen_is_food((line.value->>'id')::bigint)
$$;

update public.sale_items set kitchen_food=true where public.kitchen_is_food(menu_item_id);
update public.table_orders set kitchen_items=public.kitchen_food_lines(items);

create table public.kitchen_order_stages (
  order_id bigint primary key references public.table_orders(id) on delete cascade,
  stage text not null check (stage in ('preparing','ready')),
  updated_at timestamptz not null default now(),
  updated_by uuid not null references public.staff_profiles(id)
);
alter table public.kitchen_order_stages enable row level security;

create function public.kitchen_order_progress(
  order_ids bigint[]
) returns table(order_id bigint, stage text)
language sql stable security definer set search_path = '' as $$
  select k.order_id,k.stage from public.kitchen_order_stages k where k.order_id=any(order_ids)
    and public.staff_role_for('orders') in ('admin','manager','cashier','server','staff')
$$;

create function public.kitchen_require_chef() returns void
language plpgsql stable set search_path = '' as $$
begin
  if public.staff_role_for(null) is distinct from 'chef' then
    raise exception 'Choose the Chef workspace to access the kitchen.';
  end if;
end;
$$;

create function public.kitchen_snapshot_sale() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  new.kitchen_food := public.kitchen_is_food(new.menu_item_id);
  return new;
end;
$$;
create trigger kitchen_snapshot_sale before insert on public.sale_items
for each row execute function public.kitchen_snapshot_sale();

create function public.kitchen_snapshot_order() returns trigger
language plpgsql security definer set search_path = '' as $$
declare chef_id uuid;
begin
  new.kitchen_items := public.kitchen_food_lines(new.items);
  if new.kitchen_items <> '[]'::jsonb then
    for chef_id in select p.id from public.staff_profiles p where p.status='active'
      and 'chef'=any(public.staff_workspace_roles(p)) order by p.id
    loop
      perform public.push_staff_notice('personal','kitchen-order','New kitchen order',
        'Food items are waiting in the kitchen queue.','kitchen-orders',new.id::text,chef_id);
    end loop;
  end if;
  return new;
end;
$$;
create trigger kitchen_snapshot_order before insert on public.table_orders
for each row execute function public.kitchen_snapshot_order();

create function public.kitchen_orders(history_day date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.kitchen_require_chef();
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.created_at desc,queue.id desc),'[]'::jsonb) into result
  from (
    select o.id,o.created_at,t.label,o.kitchen_items as items,
      case when o.status in ('served','cancelled') then o.status
        when o.ready_at is not null then 'ready'
        when k.stage is not null then k.stage else 'new' end as stage
    from public.table_orders o join public.dining_tables t on t.id=o.table_id
    left join public.kitchen_order_stages k on k.order_id=o.id
    where o.kitchen_items <> '[]'::jsonb and
      (o.status in ('pending','accepted') or
        (o.created_at at time zone 'Africa/Lagos')::date=coalesce(history_day,(now() at time zone 'Africa/Lagos')::date))
  ) queue;
  return result;
end;
$$;

create function public.kitchen_set_order(order_key bigint,next_stage text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  current_order public.table_orders%rowtype;
  prior text;
begin
  perform public.kitchen_require_chef();
  select * into current_order from public.table_orders where id=order_key for update;
  if not found or current_order.kitchen_items='[]'::jsonb
    or current_order.status not in ('pending','accepted') then
    raise exception 'This kitchen order is no longer open.';
  end if;
  select stage into prior from public.kitchen_order_stages where order_id=order_key;
  if current_order.ready_at is not null then prior := 'ready'; end if;
  if next_stage=prior then return; end if;
  if next_stage is null or not ((next_stage='preparing' and prior is null)
    or (next_stage='ready' and coalesce(prior,'')='preparing')) then
    raise exception 'Refresh the kitchen queue and check the order stage.';
  end if;
  insert into public.kitchen_order_stages(order_id,stage,updated_by)
  values(order_key,next_stage,auth.uid())
  on conflict(order_id) do update set stage=excluded.stage,updated_by=excluded.updated_by,updated_at=now();
  if jsonb_array_length(current_order.items)=jsonb_array_length(current_order.kitchen_items) then
    update public.table_orders set status='accepted',handled_by=auth.uid(),handled_at=now(),
      ready_at=case when next_stage='ready' then now() else ready_at end
    where id=order_key;
  end if;
end;
$$;

create function public.kitchen_transactions(first_day date,last_day date,food_item bigint,
  before_day date default null,before_sale uuid default null)
returns table(sale_id uuid,business_day date,sale_number bigint,voided boolean,cashier text,food_total numeric,items jsonb)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.kitchen_require_chef();
  if first_day is null or last_day is null or not isfinite(first_day) or not isfinite(last_day)
    or last_day < first_day or last_day-first_day > 365
    or (before_day is null) <> (before_sale is null) then
    raise exception 'Choose a date range of up to 366 days.';
  end if;
  return query
    select s.id,s.sale_date,s.sale_number,s.voided,p.name,sum(i.quantity*i.unit_price),
      jsonb_agg(jsonb_build_object('name',i.item_name,'quantity',i.quantity,'price',i.unit_price) order by i.item_name)
    from public.sales s join public.sale_items i on i.sale_id=s.id and i.kitchen_food
    left join public.staff_profiles p on p.id=s.recorded_by
    where s.sale_date between first_day and last_day
      and (food_item is null or i.menu_item_id=food_item)
      and (before_day is null or (s.sale_date,s.id)<(before_day,before_sale))
    group by s.id,p.name order by s.sale_date desc,s.id desc limit 51;
end;
$$;

create table public.kitchen_stock_items (
  item_id bigint primary key references public.inventory(id) on delete cascade
);
alter table public.kitchen_stock_items enable row level security;

create function public.kitchen_owns_stock(stock bigint) returns boolean
language sql stable set search_path = '' as $$
  select (
    exists(select 1 from public.kitchen_stock_items where item_id=stock)
    or exists(select 1 from public.menu_stock_links l where l.inventory_id=stock and public.kitchen_is_food(l.menu_item_id))
  ) and not exists(select 1 from public.menu_stock_links l where l.inventory_id=stock and not public.kitchen_is_food(l.menu_item_id))
$$;

insert into public.kitchen_stock_items(item_id)
select i.id from public.inventory i where public.kitchen_owns_stock(i.id);

create function public.kitchen_catalog() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.kitchen_require_chef();
  return jsonb_build_object(
    'categories',(select coalesce(jsonb_agg(to_jsonb(c) order by c.name),'[]'::jsonb)
      from public.menu_categories c where c.menu_group='food' and c.merged_into is null),
    'menu',(select coalesce(jsonb_agg(to_jsonb(m) order by m.name),'[]'::jsonb)
      from public.menu_items m where public.kitchen_is_food(m.id)),
    'stock',(select coalesce(jsonb_agg(to_jsonb(i) order by i.name),'[]'::jsonb)
      from public.inventory i where i.archived_at is null and public.kitchen_owns_stock(i.id)),
    'recipes',(select coalesce(jsonb_agg(to_jsonb(l)),'[]'::jsonb)
      from public.menu_stock_links l where public.kitchen_is_food(l.menu_item_id) and public.kitchen_owns_stock(l.inventory_id))
  );
end;
$$;

create function public.kitchen_stock_history(first_day date,last_day date)
returns table(item_name text,unit text,delta numeric,balance numeric,reason text,created_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.kitchen_require_chef();
  if first_day is null or last_day is null or not isfinite(first_day) or not isfinite(last_day)
    or last_day < first_day or last_day-first_day > 365 then raise exception 'Choose a date range of up to 366 days.'; end if;
  return query select i.name,i.unit,m.delta,m.balance,m.reason,m.created_at
    from public.stock_movements m join public.inventory i on i.id=m.item_id
    where public.kitchen_owns_stock(i.id) and m.created_at >= first_day::timestamp at time zone 'Africa/Lagos'
      and m.created_at < (last_day+1)::timestamp at time zone 'Africa/Lagos'
    order by m.id desc limit 100;
end;
$$;

create function public.kitchen_stock_move(stock bigint,change numeric,note text) returns void
language plpgsql set search_path = '' as $$
declare new_balance numeric;
begin
  if change is null or change=0 or abs(change)>999999999.999 or change<>round(change,3)
    or length(trim(coalesce(note,''))) not between 1 and 200 then raise exception 'Enter a quantity and a reason.'; end if;
  perform 1 from public.inventory i where i.id=stock and i.archived_at is null for update;
  if not found or not public.kitchen_owns_stock(stock) then raise exception 'Choose kitchen-only stock.'; end if;
  update public.inventory i set quantity=i.quantity+change
    where i.id=stock and i.quantity+change between 0 and 999999999.999 returning i.quantity into new_balance;
  if not found then raise exception 'Check the available stock and quantity.'; end if;
  insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(stock,change,new_balance,trim(note),auth.uid());
end;
$$;

create table public.kitchen_stock_requests (
  id uuid primary key,
  details jsonb not null,
  result bigint,
  recorded_by uuid not null
);
alter table public.kitchen_stock_requests enable row level security;

create function public.kitchen_save_stock(request_key uuid, details jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  stock bigint := (details->>'stock_id')::bigint;
  quantity numeric := (details->>'quantity')::numeric;
  threshold numeric := (details->>'threshold')::numeric;
  prior public.kitchen_stock_requests%rowtype;
begin
  perform public.kitchen_require_chef();
  if request_key is null or jsonb_typeof(details) is distinct from 'object' then raise exception 'Enter a stock request.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('kitchen-stock:' || request_key::text,0));
  select * into prior from public.kitchen_stock_requests where id=request_key;
  if found then
    if prior.recorded_by=auth.uid() and prior.details=details then return prior.result; end if;
    raise exception 'This stock submission was already recorded.';
  end if;
  perform public.require_open_business_day((now() at time zone 'Africa/Lagos')::date);
  if details->>'operation'='add' then
    if quantity is null or quantity<0 or quantity>999999999.999 or quantity<>round(quantity,3) then
      raise exception 'Enter a valid opening quantity.';
    end if;
    if exists(select 1 from public.inventory where public.stock_item_match_key(name)=public.stock_item_match_key(details->>'name')) then
      raise exception 'Matching stock already exists. Ask a manager to review the existing item.';
    end if;
    insert into public.inventory(name,unit) values(trim(details->>'name'),trim(details->>'unit')) returning id into stock;
    insert into public.kitchen_stock_items values(stock);
    if not public.kitchen_owns_stock(stock) then raise exception 'This name matches menu stock outside Food.'; end if;
    if quantity>0 then perform public.kitchen_stock_move(stock,quantity,'Kitchen opening stock'); end if;
  elsif details->>'operation'='movement' then
    perform public.kitchen_stock_move(stock,quantity,details->>'note');
  elsif details->>'operation'='threshold' then
    perform 1 from public.inventory where id=stock and archived_at is null for update;
    if not found or not public.kitchen_owns_stock(stock) then raise exception 'Choose kitchen-only stock.'; end if;
    if threshold is not null and (threshold<=0 or threshold>999999999.999 or threshold<>round(threshold,3)) then
      raise exception 'Enter a positive threshold or leave it blank to alert at zero.';
    end if;
    update public.inventory set reorder_level=threshold where id=stock;
  else raise exception 'Choose a kitchen stock operation.';
  end if;
  insert into public.kitchen_stock_requests values(request_key,details,stock,auth.uid());
  return stock;
end;
$$;

create function public.kitchen_food_category(category_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.kitchen_require_chef();
  if length(trim(coalesce(category_name,''))) not between 1 and 100 then raise exception 'Enter a food category name.'; end if;
  insert into public.menu_categories(name,menu_group) values(trim(category_name),'food');
end;
$$;

-- Chef recipes are linked explicitly through the food-only endpoint.
create or replace function public.link_stock_on_menu_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role_for(null) is distinct from 'chef' then
    perform public.link_matching_menu_stock(new.id);
  end if;
  return new;
end;
$$;

create or replace function public.link_stock_on_inventory_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare matching_menu bigint;
begin
  if public.staff_role_for(null) is distinct from 'chef' and new.archived_at is null then
    select id into matching_menu from public.menu_items
    where public.stock_item_match_key(name)=public.stock_item_menu_key(new.name,new.unit);
    if found then perform public.link_matching_menu_stock(matching_menu); end if;
  end if;
  return new;
end;
$$;

create policy chef_upload_menu_media on storage.objects for insert to authenticated
  with check (bucket_id='menu-media' and public.staff_role()='chef'
    and name ~ '^[0-9a-f-]{36}[.](jpg|png|webp)$');

create function public.kitchen_save_food(food_id bigint,details jsonb) returns bigint
language plpgsql security definer set search_path = '' as $$
declare dish public.menu_items%rowtype := jsonb_populate_record(null::public.menu_items,details);
begin
  perform public.kitchen_require_chef();
  perform 1 from public.menu_categories c where c.id=dish.category_id and c.menu_group='food'
    and c.merged_into is null for share;
  if not found then raise exception 'Choose a food category.'; end if;
  if dish.name is null or length(trim(dish.name)) not between 1 and 100 or dish.price is null then
    raise exception 'Enter a dish name and price.';
  end if;
  if food_id is null then
    perform pg_advisory_xact_lock(hashtextextended('menu-stock:' || public.stock_item_match_key(dish.name),0));
  else
    perform 1 from public.menu_items where id=food_id for update;
    if not found or not public.kitchen_is_food(food_id) then raise exception 'Choose a food menu item.'; end if;
  end if;
  if exists(select 1 from public.menu_items m where m.id is distinct from food_id
    and public.stock_item_match_key(m.name)=public.stock_item_match_key(dish.name)) then
    raise exception 'That menu item name is already in use.';
  end if;
  if food_id is null then
    insert into public.menu_items(category_id,name,description,price,available,selling_unit,is_extra,ordering_paused,spice_level,allergen_notes,photo_path)
    values(dish.category_id,trim(dish.name),coalesce(dish.description,''),dish.price,coalesce(dish.available,true),
      coalesce(dish.selling_unit,'plate'),coalesce(dish.is_extra,false),true,
      coalesce(dish.spice_level,''),coalesce(dish.allergen_notes,''),dish.photo_path) returning id into food_id;
  else
    update public.menu_items m set category_id=dish.category_id,name=trim(dish.name),description=coalesce(dish.description,''),
      price=dish.price,available=coalesce(dish.available,true),selling_unit=coalesce(dish.selling_unit,'plate'),
      is_extra=coalesce(dish.is_extra,false),ordering_paused=coalesce(dish.ordering_paused,false)
        or not exists(select 1 from public.menu_stock_links l where l.menu_item_id=food_id),
      spice_level=coalesce(dish.spice_level,''),allergen_notes=coalesce(dish.allergen_notes,''),
      photo_path=case when details ? 'photo_path' then dish.photo_path else m.photo_path end
    where m.id=food_id;
  end if;
  return food_id;
end;
$$;

create function public.kitchen_recipe(food_id bigint,stock_id bigint,units numeric) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.kitchen_require_chef();
  perform 1 from public.menu_items where id=food_id for update;
  if not found or not public.kitchen_is_food(food_id) then raise exception 'Choose a food menu item.'; end if;
  perform 1 from public.inventory where id=stock_id and archived_at is null for update;
  if not found or not public.kitchen_owns_stock(stock_id) then raise exception 'Choose kitchen-only stock.'; end if;
  insert into public.kitchen_stock_items(item_id) values(stock_id) on conflict do nothing;
  if units is null then
    delete from public.menu_stock_links where menu_item_id=food_id and inventory_id=stock_id;
    update public.menu_items set ordering_paused=true where id=food_id
      and not exists(select 1 from public.menu_stock_links where menu_item_id=food_id);
  elsif units<=0 or units>999999999.999 or units<>round(units,3) then
    raise exception 'Enter a positive amount with up to three decimal places.';
  else
    insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale) values(food_id,stock_id,units)
    on conflict(menu_item_id,inventory_id) do update set units_per_sale=excluded.units_per_sale;
  end if;
end;
$$;

create function public.kitchen_record_batch(batch_id uuid,output_stock bigint,plate_count integer,recipe_menu bigint,batch_note text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  prior public.kitchen_batches%rowtype;
  ingredient record;
  label text := trim(coalesce(batch_note,''));
begin
  perform public.kitchen_require_chef();
  if batch_id is null or plate_count is null or plate_count not between 1 and 100000
    or length(label) not between 1 and 120 then raise exception 'Enter a plate count and batch note.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('kitchen-batch:' || batch_id::text,0));
  select * into prior from public.kitchen_batches where id=batch_id;
  if found then
    if prior.stock_id=output_stock and prior.plates=plate_count and prior.recipe_id is not distinct from recipe_menu
      and prior.note=label and prior.recorded_by=auth.uid() then return; end if;
    raise exception 'This batch submission was already recorded.';
  end if;
  perform public.require_open_business_day((now() at time zone 'Africa/Lagos')::date);
  if recipe_menu is not null then
    perform 1 from public.menu_items where id=recipe_menu for share;
    if not found or not public.kitchen_is_food(recipe_menu) or not exists (
      select 1 from public.menu_stock_links where menu_item_id=recipe_menu
    ) or exists (
      select 1 from public.menu_stock_links where menu_item_id=recipe_menu and inventory_id=output_stock
    ) then raise exception 'Choose a food recipe that uses different stock from the prepared plates.'; end if;
  end if;
  perform i.id from public.inventory i where i.id=output_stock or i.id in
    (select inventory_id from public.menu_stock_links where menu_item_id=recipe_menu) order by i.id for update;
  if not exists(select 1 from public.inventory where id=output_stock and archived_at is null
    and lower(trim(unit)) in ('plate','plates','portion','portions','serving','servings')) then
    raise exception 'Choose stock measured in plates, portions or servings.';
  end if;
  for ingredient in select inventory_id,units_per_sale from public.menu_stock_links where menu_item_id=recipe_menu order by inventory_id
  loop
    perform public.kitchen_stock_move(ingredient.inventory_id,-plate_count*ingredient.units_per_sale,'Kitchen batch: ' || label);
  end loop;
  perform public.kitchen_stock_move(output_stock,plate_count,'Kitchen batch: ' || label);
  insert into public.kitchen_batches(id,stock_id,plates,recipe_id,note,recorded_by)
  values(batch_id,output_stock,plate_count,recipe_menu,label,auth.uid());
end;
$$;

create function public.kitchen_notice_low_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare chef_id uuid;
begin
  if new.quantity <= coalesce(new.reorder_level,0) and
    (old.quantity > coalesce(old.reorder_level,0) or (new.quantity=0 and old.quantity>0))
    and new.archived_at is null and public.kitchen_owns_stock(new.id) then
    for chef_id in select p.id from public.staff_profiles p where p.status='active'
      and 'chef'=any(public.staff_workspace_roles(p)) order by p.id
    loop
      perform public.push_staff_notice('personal','kitchen-low-stock','Kitchen stock needs attention',
        new.name || ' has ' || new.quantity || ' ' || new.unit || ' remaining.','kitchen-stock',new.id::text,chef_id);
    end loop;
  end if;
  return new;
end;
$$;
create trigger kitchen_notice_low_stock after update of quantity,reorder_level on public.inventory
for each row execute function public.kitchen_notice_low_stock();

revoke all on function public.kitchen_require_chef(),public.kitchen_is_food(bigint),public.kitchen_food_lines(jsonb),
  public.kitchen_owns_stock(bigint),public.kitchen_stock_move(bigint,numeric,text),
  public.kitchen_snapshot_sale(),public.kitchen_snapshot_order(),public.kitchen_notice_low_stock()
  from public,anon,authenticated;
revoke all on function public.kitchen_orders(date),public.kitchen_order_progress(bigint[]),public.kitchen_set_order(bigint,text),
  public.kitchen_transactions(date,date,bigint,date,uuid),public.kitchen_catalog(),public.kitchen_stock_history(date,date),
  public.kitchen_save_stock(uuid,jsonb),public.kitchen_food_category(text),public.kitchen_save_food(bigint,jsonb),
  public.kitchen_recipe(bigint,bigint,numeric),public.kitchen_record_batch(uuid,bigint,integer,bigint,text)
  from public,anon,authenticated;
grant execute on function public.kitchen_orders(date),public.kitchen_order_progress(bigint[]),public.kitchen_set_order(bigint,text),
  public.kitchen_transactions(date,date,bigint,date,uuid),public.kitchen_catalog(),public.kitchen_stock_history(date,date),
  public.kitchen_save_stock(uuid,jsonb),public.kitchen_food_category(text),public.kitchen_save_food(bigint,jsonb),
  public.kitchen_recipe(bigint,bigint,numeric),public.kitchen_record_batch(uuid,bigint,integer,bigint,text)
  to authenticated;

commit;
