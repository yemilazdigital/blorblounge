begin;

-- Prepared food is a sellable service independently of inventory balances.
-- Existing recipes remain available for manual kitchen movements and batch preparation.

create or replace function public.deduct_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  missing_name text;
  movement record;
  new_balance numeric;
  movement_id bigint;
begin
  select i.item_name into missing_name from inserted_sale_items i
  where i.game_kind is null and not coalesce(i.kitchen_food,false) and not exists (select 1 from public.menu_stock_links l where l.menu_item_id = i.menu_item_id)
  order by i.menu_item_id limit 1;
  if found then
    raise exception 'No stock recipe for %. Ask a manager to link it in Inventory.', missing_name;
  end if;

  insert into public.sale_stock_components(sale_id,menu_item_id,inventory_id,quantity)
  select i.sale_id,i.menu_item_id,l.inventory_id,l.units_per_sale * i.quantity
  from inserted_sale_items i join public.menu_stock_links l using (menu_item_id)
  where i.game_kind is null and not coalesce(i.kitchen_food,false);
  for movement in
    select c.inventory_id,c.sale_id,sum(c.quantity) as quantity
    from public.sale_stock_components c
    join inserted_sale_items i using (sale_id,menu_item_id)
    group by c.inventory_id,c.sale_id order by c.inventory_id,c.sale_id
  loop
    update public.inventory set quantity = quantity - movement.quantity
    where id = movement.inventory_id and archived_at is null and quantity >= movement.quantity
    returning quantity into new_balance;
    if not found then
      raise exception 'Insufficient stock for %. No sale was saved.',
        (select name from public.inventory where id = movement.inventory_id);
    end if;
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(movement.inventory_id,-movement.quantity,new_balance,'Sale ' || movement.sale_id,auth.uid())
    returning id into movement_id;
    perform public.snapshot_inventory_cost(movement_id,movement.inventory_id,movement.sale_id);
  end loop;
  return null;
end;
$$;

create or replace function public.sale_ready_menu_items() returns table(menu_item_id bigint)
language sql stable security definer set search_path = '' as $$
  select m.id from public.menu_items m join public.menu_categories c on c.id=m.category_id
  where m.available and ((c.menu_group='food' and not m.ordering_paused) or
    (c.menu_group<>'food' and (m.game_kind is not null or exists(select 1 from public.menu_stock_links l where l.menu_item_id=m.id)))) and public.staff_role_for('sales') in ('admin','manager','cashier','staff','server')
$$;

create or replace function public.save_pending_sale(
  draft_key uuid, assigned_cashier uuid, server_id bigint, business_date date, sale_notes text,
  sale_lines jsonb, expected_version integer default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_role text;
  draft public.pending_sales%rowtype;
  cashier record;
  items_snapshot jsonb;
  total numeric;
  item_count integer;
  matched integer;
begin
  -- Serialize capacity checks, including automatic assignment by different waitstaff.
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  perform 1 from public.staff_profiles where id=actor and status='active' for share;
  actor_role := public.staff_role_for('sales');
  if coalesce(actor_role,'') not in ('cashier','server') then raise exception 'Cashier or waitstaff access required.'; end if;
  if draft_key is null then raise exception 'The booking reference is missing.'; end if;

  select * into draft from public.pending_sales d where d.id=draft_key for update;
  if found then
    if draft.service_order_id is not null then raise exception 'This bill is linked to a served table order.'; end if;
    if expected_version is null and draft.booked_by=actor and draft.booked_role=actor_role then return draft.id; end if;
    if not ((actor_role='cashier' and draft.cashier_id=actor)
      or (actor_role='server' and draft.booked_role='server' and draft.booked_by=actor)) then
      raise exception 'You can only edit your own bookings or sales assigned to you as cashier.';
    end if;
    if draft.status <> 'pending' then raise exception 'This sale is no longer pending.'; end if;
    if draft.version is distinct from expected_version then raise exception 'This pending sale changed. Refresh before editing.'; end if;
  elsif expected_version is not null then
    raise exception 'This pending sale could not be found.';
  end if;

  if actor_role='server' and draft.id is not null then
    -- Keep the booking with its original cashier, shift and business date.
    server_id := draft.waitress_id;
    business_date := draft.sale_date;
    select draft.cashier_id as cashier_id, draft.shift_id as shift_id into cashier;
  else
    if actor_role='server' then
      select w.id into server_id from public.waitresses w where w.staff_id=actor and w.active;
      business_date := (now() at time zone 'Africa/Lagos')::date;
    else
      assigned_cashier := actor;
    end if;
    select candidate.* into cashier from public.pending_sale_cashiers() candidate
    where (assigned_cashier is null or candidate.cashier_id=assigned_cashier)
      and (draft.id is not null or candidate.pending_count < 20)
    order by candidate.pending_count,candidate.shift_id
    limit 1;
    if not found then
      if actor_role='cashier' then raise exception 'Check in as cashier and keep fewer than 20 pending sales before adding another.';
      else raise exception 'No selected cashier on shift has room for another pending sale. Choose another cashier or try again.'; end if;
    end if;
    perform 1 from public.staff_profiles p where p.id=cashier.cashier_id
      and 'cashier'=any(public.staff_workspace_roles(p)) for share;
    if not found then raise exception 'The selected account is no longer a cashier.'; end if;
    perform 1 from public.shifts where id=cashier.shift_id and clock_out is null for share;
    if not found then raise exception 'The cashier has checked out. Refresh and choose a cashier on shift.'; end if;
  end if;
  if server_id is null or not exists (select 1 from public.waitresses w where w.id=server_id and w.active) then
    raise exception 'Choose an active waitstaff account.';
  end if;
  if business_date is null or not isfinite(business_date)
    or business_date > (now() at time zone 'Africa/Lagos')::date
    or length(coalesce(sale_notes,'')) > 500 then
    raise exception 'Check the business date and receipt notes.';
  end if;
  if jsonb_typeof(sale_lines) is distinct from 'array' then raise exception 'Add menu items for this sale.'; end if;
  item_count := jsonb_array_length(sale_lines);
  if item_count not between 1 and 100 then raise exception 'Add between 1 and 100 different menu items.'; end if;
  select count(distinct m.id),sum(m.price*r.quantity),
    jsonb_agg(jsonb_build_object('id',m.id,'name',m.name,'quantity',r.quantity,'unit_price',m.price) order by m.name,m.id)
  into matched,total,items_snapshot
  from jsonb_to_recordset(sale_lines) as r(id bigint,quantity integer,unit_price numeric)
  join public.menu_items m on m.id=r.id
  where m.available and m.price=r.unit_price and r.quantity > 0
    and (m.game_kind is not null or public.kitchen_is_food(m.id) or exists (select 1 from public.menu_stock_links l where l.menu_item_id=m.id))
    and (not public.kitchen_is_food(m.id) or not m.ordering_paused or exists (
      select 1 from jsonb_to_recordset(draft.items) old_line(id bigint,quantity integer)
      where old_line.id=m.id and old_line.quantity>=r.quantity));
  if matched <> item_count or total is null or total <= 0 or total > 9999999999.99 then
    raise exception 'Check the quantities, current prices and stock links. Use one line per item.';
  end if;
  if draft.id is not null then
    update public.pending_sales d set waitress_id=server_id,sale_date=business_date,notes=coalesce(sale_notes,''),
      items=items_snapshot,amount=total,updated_at=now(),version=version+1,shift_id=cashier.shift_id
    where d.id=draft_key;
  else
    insert into public.pending_sales(id,cashier_id,shift_id,booked_by,booked_role,waitress_id,sale_date,notes,items,amount)
    values(draft_key,cashier.cashier_id,cashier.shift_id,actor,actor_role,server_id,business_date,coalesce(sale_notes,''),items_snapshot,total);
    if actor_role='server' then
      perform public.push_staff_notice('personal','pending-sale','Sale booking received','Waitstaff sent a sale for payment.',
        'pending-sales',draft_key::text,cashier.cashier_id);
    end if;
  end if;
  return draft_key;
end;
$$;

create or replace function public.record_itemised_sale(
  sale_key uuid,server_id bigint,payment_method text,business_date date,sale_notes text,items jsonb,checkout jsonb
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can finalize a sale.';
  end if;
  if exists (select 1 from public.pending_sales d where d.id=sale_key) then
    raise exception 'Finalize this sale from the pending queue.';
  end if;
  if not exists(select 1 from public.sales where id=sale_key) and jsonb_typeof(items)='array' and exists (select 1 from jsonb_to_recordset(items) line(id bigint) join public.menu_items m on m.id=line.id
    where public.kitchen_is_food(m.id) and m.ordering_paused) then raise exception 'A food item is paused. Refresh the menu.'; end if;
  perform public.post_cashier_sale(sale_key,server_id,payment_method,business_date,sale_notes,items,checkout);
end;
$$;

create or replace function public.save_service_order(order_key uuid,table_key bigint,order_lines jsonb,order_note text,
  existing_id bigint default null,expected_version integer default null)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  ticket public.table_orders%rowtype;
  snapshot jsonb;
  food jsonb;
  amount numeric;
  matched integer;
  result bigint;
  chef_id uuid;
begin
  if public.staff_role_for('orders') is distinct from 'server' then raise exception 'Choose the Waitstaff workspace.'; end if;
  if order_key is null or jsonb_typeof(order_lines) is distinct from 'array'
    or length(coalesce(order_note,''))>200 then raise exception 'Check the order items and preparation note.'; end if;
  if jsonb_array_length(order_lines) not between 1 and 25 then raise exception 'Choose up to 25 different items.'; end if;
  if existing_id is null then
    perform pg_advisory_xact_lock(hashtextextended(order_key::text,0));
    select * into ticket from public.table_orders where request_id=order_key;
    if found then
      if ticket.taken_by=auth.uid() then return ticket.id; end if;
      raise exception 'This order reference is already in use.';
    end if;
  else
    select * into ticket from public.table_orders where id=existing_id and taken_by=auth.uid() for update;
    if not found or ticket.status not in ('pending','accepted') or ticket.service_version is distinct from expected_version then
      raise exception 'This order changed or was served. Refresh your orders.';
    end if;
    if ticket.table_id<>table_key then raise exception 'Keep the original table on an order sent to the kitchen.'; end if;
  end if;
  perform 1 from public.dining_tables where id=table_key and active for share;
  if not found then raise exception 'Choose an active table.'; end if;

  select count(distinct m.id),sum(r.quantity*m.price),
    jsonb_agg(jsonb_build_object('id',m.id,'name',m.name,'quantity',r.quantity,'price',m.price,
      'category_id',c.id,'category_name',c.name,'menu_group',c.menu_group,'selling_unit',m.selling_unit) order by m.id)
  into matched,amount,snapshot
  from jsonb_to_recordset(order_lines) r(id bigint,quantity integer,price numeric)
  join public.menu_items m on m.id=r.id join public.menu_categories c on c.id=m.category_id
  where m.available and not m.ordering_paused and m.price=r.price and r.quantity between 1 and 20
    and (c.menu_group='food' or exists(select 1 from public.menu_stock_links where menu_item_id=m.id));
  if matched <> jsonb_array_length(order_lines) or amount is null or amount<=0 or amount>9999999999.99 then
    raise exception 'Check availability, current prices and stock recipes. Use one line per item.';
  end if;

  if existing_id is null then
    insert into public.table_orders(request_id,table_id,items,total,taken_by,service_note)
    values(order_key,table_key,snapshot,amount,auth.uid(),coalesce(order_note,'')) returning id into result;
    return result;
  end if;

  -- Reuse the table-order stock validation for edits to live tickets.
  food := public.kitchen_food_lines(snapshot);
  update public.table_orders set items=snapshot,total=amount,kitchen_items=food,
    service_note=coalesce(order_note,''),service_version=service_version+1,
    ready_at=case when food is distinct from ticket.kitchen_items or coalesce(order_note,'')<>ticket.service_note
      or jsonb_array_length(food)<>jsonb_array_length(snapshot) then null else ready_at end
  where id=existing_id;
  if food is distinct from ticket.kitchen_items or coalesce(order_note,'')<>ticket.service_note then
    delete from public.kitchen_order_stages where order_id=existing_id;
    if food <> '[]'::jsonb or ticket.kitchen_items <> '[]'::jsonb then
      for chef_id in select p.id from public.staff_profiles p where p.status='active'
        and 'chef'=any(public.staff_workspace_roles(p)) order by p.id
      loop
        perform public.push_staff_notice('personal','kitchen-order-changed','Kitchen order changed',
          case when food='[]'::jsonb then 'Food was removed from order #' || existing_id || '.'
            else 'Review the updated food or note on order #' || existing_id || '.' end,
          'kitchen-orders',existing_id::text,chef_id);
      end loop;
    end if;
  end if;
  return existing_id;
end;
$$;

create or replace function public.queue_service_bill(order_key bigint,assigned_cashier uuid default null) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  ticket public.table_orders%rowtype;
  actor_role text := public.staff_role_for('sales');
  cashier record;
  roster_id bigint;
  draft_id uuid;
  previous public.pending_sales%rowtype;
  bill_lines jsonb;
  today date := (now() at time zone 'Africa/Lagos')::date;
  table_name text;
  booking bigint;
begin
  if coalesce(actor_role,'') not in ('server','cashier') then raise exception 'Cashier or waitstaff access required.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  select * into ticket from public.table_orders where id=order_key and taken_by is not null for update;
  if not found or (actor_role='server' and ticket.taken_by<>auth.uid()) or ticket.status<>'served' then
    raise exception 'Choose a served customer order.';
  end if;
  select * into previous from public.pending_sales where service_order_id=order_key and status<>'cancelled' for update;
  if found then
    if actor_role='cashier' and previous.cashier_id<>auth.uid() then raise exception 'A cashier already has this bill.'; end if;
    return previous.booking_number;
  end if;
  perform public.require_open_business_day(today);
  select w.id into roster_id from public.waitresses w where w.staff_id=ticket.taken_by;
  if not found then raise exception 'The original waitstaff roster entry is missing.'; end if;
  if actor_role='cashier' then assigned_cashier := auth.uid(); end if;
  select candidate.* into cashier from public.pending_sale_cashiers() candidate
    where (assigned_cashier is null or candidate.cashier_id=assigned_cashier) and candidate.pending_count<20
    order by candidate.pending_count,candidate.shift_id limit 1;
  if not found then raise exception 'Choose a cashier on shift with fewer than 20 pending sales.'; end if;
  perform 1 from public.staff_profiles p where p.id=cashier.cashier_id and p.status='active'
    and 'cashier'=any(public.staff_workspace_roles(p)) for share;
  if not found then raise exception 'That cashier is no longer available.'; end if;
  perform 1 from public.shifts where id=cashier.shift_id and clock_out is null for share;
  if not found then raise exception 'That cashier has checked out.'; end if;

  if exists(
    select 1 from jsonb_to_recordset(ticket.items) line(id bigint,menu_group text)
    where not coalesce(line.menu_group='food',public.kitchen_is_food(line.id),false)
      and not exists(select 1 from public.menu_stock_links l where l.menu_item_id=line.id)
  ) then raise exception 'A stock recipe is missing. Ask a manager to restore the recipe before collecting payment.'; end if;
  select jsonb_agg(line || jsonb_build_object('unit_price',line->'price')) into bill_lines
    from jsonb_array_elements(ticket.items) lines(line);
  select label into table_name from public.dining_tables where id=ticket.table_id;
  draft_id := gen_random_uuid();
  insert into public.pending_sales(id,cashier_id,shift_id,booked_by,booked_role,waitress_id,sale_date,notes,items,amount,service_order_id)
  values(draft_id,cashier.cashier_id,cashier.shift_id,ticket.taken_by,'server',roster_id,today,
    table_name || ' | Table order #' || order_key,bill_lines,ticket.total,order_key)
  returning booking_number into booking;
  if actor_role='server' then
    perform public.push_staff_notice('personal','pending-sale','Table bill ready for payment',
      'Waitstaff sent the full bill for order #' || order_key || '.','pending-sales',draft_id::text,cashier.cashier_id);
  end if;
  return booking;
end;
$$;

create or replace function public.menu_order_states()
returns table (id bigint,name text,ordering_paused boolean,sold_out boolean)
language sql stable security definer set search_path = '' as $$
  select m.id,m.name,m.ordering_paused,not public.kitchen_is_food(m.id) and m.game_kind is null and (
    not exists(select 1 from public.menu_stock_links l where l.menu_item_id=m.id) or exists (
    select 1 from public.menu_stock_links l
    join public.inventory i on i.id = l.inventory_id
    where l.menu_item_id = m.id and (i.archived_at is not null or i.quantity < l.units_per_sale)
  ))
  from public.menu_items m
  where m.available or public.staff_role_for('menu') in ('admin','manager')
  order by m.name,m.id
$$;

create or replace function public.check_table_order_availability()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  unavailable text;
begin
  perform m.id from public.menu_items m
  join jsonb_to_recordset(new.items) as item(id bigint) on item.id = m.id
  order by m.id for share of m;

  select m.name into unavailable from public.menu_items m
  join jsonb_to_recordset(new.items) as item(id bigint,price numeric) on item.id = m.id
  where not m.available or m.ordering_paused or m.price <> item.price or m.game_kind is not null
    or (not public.kitchen_is_food(m.id) and not exists(select 1 from public.menu_stock_links l where l.menu_item_id=m.id))
  order by m.id limit 1;
  if found then raise exception '% is unavailable for ordering. Refresh the menu and review your order.', unavailable; end if;

  perform i.id from public.inventory i
  where exists (
    select 1 from public.menu_stock_links l
    join jsonb_to_recordset(new.items) as item(id bigint) on item.id = l.menu_item_id
    where l.inventory_id = i.id and not public.kitchen_is_food(item.id)
  ) order by i.id for share;

  select string_agg(distinct item.name, ', ' order by item.name) into unavailable
  from jsonb_to_recordset(new.items) as item(id bigint,name text)
  join public.menu_stock_links l on l.menu_item_id = item.id
  where not public.kitchen_is_food(item.id) and l.inventory_id in (
    select links.inventory_id from public.menu_stock_links links
    join jsonb_to_recordset(new.items) as ordered(id bigint,quantity integer) on ordered.id = links.menu_item_id
    join public.inventory i on i.id = links.inventory_id
    where not public.kitchen_is_food(ordered.id)
    group by links.inventory_id,i.quantity,i.archived_at
    having i.archived_at is not null or sum(links.units_per_sale * ordered.quantity) > i.quantity
  );
  if unavailable is not null then
    raise exception 'There is insufficient stock for %. Reduce quantities or ask a member of staff.', unavailable;
  end if;
  return new;
end;
$$;

create or replace function public.kitchen_save_food(food_id bigint,details jsonb) returns bigint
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
      coalesce(dish.selling_unit,'plate'),coalesce(dish.is_extra,false),coalesce(dish.ordering_paused,false),
      coalesce(dish.spice_level,''),coalesce(dish.allergen_notes,''),dish.photo_path) returning id into food_id;
  else
    update public.menu_items m set category_id=dish.category_id,name=trim(dish.name),description=coalesce(dish.description,''),
      price=dish.price,available=coalesce(dish.available,true),selling_unit=coalesce(dish.selling_unit,'plate'),
      is_extra=coalesce(dish.is_extra,false),ordering_paused=coalesce(dish.ordering_paused,false),
      spice_level=coalesce(dish.spice_level,''),allergen_notes=coalesce(dish.allergen_notes,''),
      photo_path=case when details ? 'photo_path' then dish.photo_path else m.photo_path end
    where m.id=food_id;
  end if;
  return food_id;
end;
$$;

create or replace function public.kitchen_recipe(food_id bigint,stock_id bigint,units numeric) returns void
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
  elsif units<=0 or units>999999999.999 or units<>round(units,3) then
    raise exception 'Enter a positive amount with up to three decimal places.';
  else
    insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale) values(food_id,stock_id,units)
    on conflict(menu_item_id,inventory_id) do update set units_per_sale=excluded.units_per_sale;
  end if;
end;
$$;

create or replace function public.save_menu_serving(menu_id bigint, details jsonb, stock_id bigint,
  deduction numeric, stock_unit text, opening_quantity numeric, cost_price numeric,
  apply_threshold boolean, threshold numeric)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  item public.menu_items%rowtype := jsonb_populate_record(null::public.menu_items,details);
  saved_id bigint := menu_id;
  item_key text := public.stock_item_match_key(item.name);
begin
  if coalesce(public.staff_role_for('menu'),'') not in ('admin','manager') then
    raise exception 'Menu management access required.';
  end if;
  if menu_id is not null and coalesce(public.staff_role_for('menu'),'') <> 'admin' then
    raise exception 'Administrator access required to edit menu items.';
  end if;
  if item_key is null or item_key = '' or item.price is null or item.price < 0 then
    raise exception 'Enter a menu item name and valid price.';
  end if;
  if menu_id is null then
    perform pg_advisory_xact_lock(hashtextextended('menu-stock:' || item_key,0));
    if exists(select 1 from public.menu_items where public.stock_item_match_key(name)=item_key) then
      raise exception 'A menu item with this name already exists.';
    end if;
    if stock_id is null and not exists(select 1 from public.menu_categories c where c.id=item.category_id and c.menu_group='food') then
      if cost_price is null then
        perform public.create_menu_item_with_stock(item.category_id,item.name,item.description,item.price,item.available,
          stock_unit,opening_quantity,item.photo_path,item.ordering_paused,item.spice_level,item.allergen_notes);
      else
        perform public.create_menu_item_with_stock_cost(item.category_id,item.name,item.description,item.price,item.available,
          stock_unit,opening_quantity,item.photo_path,item.ordering_paused,item.spice_level,item.allergen_notes,cost_price);
      end if;
      select id into strict saved_id from public.menu_items where public.stock_item_match_key(name)=item_key;
    else
      insert into public.menu_items(category_id,name,description,price,available,photo_path,ordering_paused,spice_level,allergen_notes)
      values(item.category_id,trim(item.name),coalesce(item.description,''),item.price,item.available,item.photo_path,
        item.ordering_paused,item.spice_level,item.allergen_notes) returning id into saved_id;
      delete from public.menu_stock_links where menu_item_id=saved_id;
    end if;
  else
    update public.menu_items m set category_id=item.category_id,name=trim(item.name),description=item.description,
      price=item.price,available=item.available,photo_path=case when details ? 'photo_path' then item.photo_path else m.photo_path end,
      ordering_paused=item.ordering_paused,spice_level=item.spice_level,allergen_notes=item.allergen_notes
    where m.id=saved_id;
    if not found then raise exception 'Menu item no longer exists.'; end if;
  end if;

  update public.menu_items set selling_unit=coalesce(item.selling_unit,'each'),is_extra=coalesce(item.is_extra,false) where id=saved_id;
  if stock_id is not null then
    perform 1 from public.inventory i where i.id=stock_id and i.archived_at is null for share;
    if not found then raise exception 'Choose active stock.'; end if;
    if deduction is null or deduction <= 0 or deduction > 999999999.999 or deduction <> round(deduction,3) then
      raise exception 'Enter a positive deduction with up to three decimal places.';
    end if;
    insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
    values(saved_id,stock_id,deduction)
    on conflict (menu_item_id,inventory_id) do update set units_per_sale=excluded.units_per_sale;
  end if;
  if apply_threshold then
    if stock_id is null then
      select l.inventory_id into strict stock_id from public.menu_stock_links l where l.menu_item_id=saved_id;
    end if;
    perform public.set_stock_reorder_level(stock_id,threshold);
  end if;
  return saved_id;
end;
$$;

create or replace function public.link_matching_menu_stock(menu_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  item_key text;
  matching_stock bigint;
  match_count bigint;
begin
  select public.stock_item_match_key(name) into item_key from public.menu_items where id = menu_id and game_kind is null and not public.kitchen_is_food(menu_id) for update;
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

create or replace function public.daily_profit_report(start_day date, end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('daily_profit',start_day,end_day);
  return (with daily as (
    select s.sale_date as day,sum(coalesce(s.net_subtotal,s.amount)) as revenue,
      count(*) filter (where c.cost is null) as missing_cost_sales,
      case when count(c.cost) = count(*) then round(sum(c.cost),2) end as cost
    from public.sales s
    left join lateral (
      select case when exists(select 1 from public.sale_items i where i.sale_id=s.id and i.kitchen_food
        and not exists(select 1 from public.sale_stock_components sc where sc.sale_id=i.sale_id and sc.menu_item_id=i.menu_item_id))
        then null when not exists (select 1 from public.sale_items i where i.sale_id=s.id and i.game_kind is null)
        then 0 when count(c.unit_cost)=count(*) then sum(-m.delta*c.unit_cost) end as cost
      from public.inventory_cost_snapshots c
      join public.stock_movements m on m.id = c.movement_id
      where c.sale_id = s.id
    ) c on true
    where not s.voided and s.sale_date between start_day and end_day
    group by s.sale_date
  )
  select coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object(
    'profit',d.revenue - d.cost,'margin',round(100 * (d.revenue - d.cost) / nullif(d.revenue,0),2))
    order by d.day desc),'[]'::jsonb) from daily d);
end;
$$;

commit;
