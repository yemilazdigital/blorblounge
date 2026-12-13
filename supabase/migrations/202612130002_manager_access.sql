begin;

alter table public.staff_profiles
  add column manager_access_enabled boolean not null default true;

create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select case
    when role = 'manager' and not manager_access_enabled then 'manager_restricted'
    else role
  end
  from public.staff_profiles where id = auth.uid() and status = 'active'
$$;

create function public.set_manager_access(target uuid, enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles
  where id = auth.uid() and role = 'admin' and status = 'active' for share;
  if not found then raise exception 'Administrator access required.'; end if;
  if enabled is null then raise exception 'Choose whether to grant manager access.'; end if;
  perform 1 from public.staff_profiles where id = target and role = 'manager' and status <> 'archived' for update;
  if not found then raise exception 'Choose a current manager account.'; end if;
  update public.staff_profiles set manager_access_enabled = enabled
  where id = target and manager_access_enabled is distinct from enabled;
end;
$$;

revoke all on function public.set_manager_access(uuid,boolean) from public,anon,authenticated;
grant execute on function public.set_manager_access(uuid,boolean) to authenticated;

-- Apply the access toggle to operations that lock the caller profile directly.
create or replace function public.manage_staff_account(
  target uuid, operation text, display_name text default null, job_role text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  actor_role text;
  teammate public.staff_profiles%rowtype;
  next_status text;
begin
  if target is null or target = auth.uid() then raise exception 'Choose another staff account.'; end if;
  perform 1 from public.staff_profiles where id in (target,auth.uid()) order by id for update;
  select public.staff_role() into actor_role from public.staff_profiles where id = auth.uid() and status = 'active';
  if actor_role is null or actor_role not in ('admin','manager') then raise exception 'Staff management access required.'; end if;
  select * into teammate from public.staff_profiles where id = target;
  if not found then raise exception 'Staff account not found.'; end if;
  if actor_role = 'manager' and teammate.role in ('manager','admin') then
    raise exception 'Only an administrator can manage managers or administrators.';
  end if;

  if operation = 'edit' then
    if teammate.status = 'archived' then raise exception 'Reinstate the account before editing it.'; end if;
    if display_name is null or length(trim(display_name)) not between 1 and 100 then raise exception 'Enter a staff name.'; end if;
    if job_role is null or job_role not in ('admin','manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef') then
      raise exception 'Choose a valid job role.';
    end if;
    if actor_role = 'manager' and job_role in ('admin','manager') then
      raise exception 'Only an administrator can assign management roles.';
    end if;
    update public.staff_profiles set name = trim(display_name), role = job_role where id = target;
    return;
  end if;

  next_status := case
    when operation = 'suspend' and teammate.status = 'active' then 'suspended'
    when operation = 'archive' and teammate.status in ('active','suspended') then 'archived'
    when operation = 'reinstate' and teammate.status in ('suspended','archived') then 'active'
  end;
  if next_status is null then raise exception 'That action is unavailable for this account status.'; end if;
  update public.staff_profiles set status = next_status where id = target;
  if next_status <> 'active' then
    update public.shifts set clock_out = now() where staff_id = target and clock_out is null;
  end if;
end;
$$;

create or replace function public.record_itemised_sale(
  sale_key uuid, server_id bigint, payment_method text, business_date date, sale_notes text, items jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  previous public.sales%rowtype;
  item_count integer;
  total numeric;
  matched integer;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager','cashier','staff') and (role <> 'manager' or manager_access_enabled) for share;
  if not found then raise exception 'Sales access required.'; end if;
  if sale_key is null or server_id is null or business_date is null or not isfinite(business_date)
      or business_date > (now() at time zone 'Africa/Lagos')::date
      or payment_method is null or payment_method not in ('Cash','Transfer','POS','Other')
      or length(coalesce(sale_notes,'')) > 500 then
    raise exception 'Check the server, payment method, date and notes.';
  end if;
  if jsonb_typeof(items) is distinct from 'array' then raise exception 'Add at least one menu item.'; end if;
  item_count := jsonb_array_length(items);
  if item_count = 0 then raise exception 'Add at least one menu item.'; end if;
  if exists (select 1 from jsonb_to_recordset(items) as i(id bigint,quantity integer,unit_price numeric)
    where i.id is null or i.quantity is null or i.quantity <= 0 or i.unit_price is null)
    or (select count(distinct i.id) from jsonb_to_recordset(items) as i(id bigint)) <> item_count then
    raise exception 'Use one line per menu item with a positive whole quantity.';
  end if;

  -- Serialize retries with the same client-generated sale ID.
  perform pg_advisory_xact_lock(hashtextextended(sale_key::text,0));
  select * into previous from public.sales where id = sale_key;
  if found then
    if previous.recorded_by = auth.uid() and previous.waitress_id = server_id and previous.payment = payment_method
        and previous.sale_date = business_date and previous.notes = coalesce(sale_notes,'')
        and (select count(*) from public.sale_items where sale_id = sale_key) = item_count
        and (select count(*) from public.sale_items l
          join jsonb_to_recordset(items) as i(id bigint,quantity integer,unit_price numeric)
            on i.id = l.menu_item_id and i.quantity = l.quantity and i.unit_price = l.unit_price
          where l.sale_id = sale_key) = item_count then
      return;
    end if;
    raise exception 'This sale was already saved or its details changed. Check recent sales.';
  end if;

  perform 1 from public.waitresses where id = server_id and active for share;
  if not found then raise exception 'Choose an active server.'; end if;
  perform 1 from public.menu_items m join jsonb_to_recordset(items) as i(id bigint) on i.id = m.id
    order by m.id for share of m;
  select count(*), sum(m.price * i.quantity) into matched,total
    from public.menu_items m
    join jsonb_to_recordset(items) as i(id bigint,quantity integer,unit_price numeric) on i.id = m.id
    where m.available and m.price = i.unit_price;

  if matched <> item_count then raise exception 'Menu availability or pricing changed. Refresh and review the items before saving.'; end if;
  if total <= 0 or total > 9999999999.99 then raise exception 'Enter items with a valid positive sale total.'; end if;

  insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes)
  values(sale_key,server_id,auth.uid(),total,payment_method,business_date,coalesce(sale_notes,''));
  insert into public.sale_items(sale_id,menu_item_id,item_name,unit_price,quantity)
  select sale_key,m.id,m.name,m.price,i.quantity
    from public.menu_items m join jsonb_to_recordset(items) as i(id bigint,quantity integer) on i.id = m.id;
end;
$$;

create or replace function public.set_stock_reorder_level(item bigint, level numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager') and (role <> 'manager' or manager_access_enabled) for share;
  if not found then raise exception 'Manager access required.'; end if;
  if level is not null and (level <= 0 or level > 999999999.999 or level <> round(level,3)) then
    raise exception 'Enter a positive threshold with up to three decimal places, or leave it blank.';
  end if;
  update public.inventory set reorder_level = level where id = item;
  if not found then raise exception 'Choose an existing stock item.'; end if;
end;
$$;

create or replace function public.set_menu_stock_link(menu_id bigint, stock_id bigint, units numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager') and (role <> 'manager' or manager_access_enabled) for share;
  if not found then raise exception 'Manager access required.'; end if;
  perform 1 from public.menu_items where id = menu_id for update;
  if not found then raise exception 'Choose an existing menu item.'; end if;
  if stock_id is null or units is null then
    delete from public.menu_stock_links where menu_item_id = menu_id
      and (stock_id is null or inventory_id = stock_id);
    return;
  end if;
  if units <= 0 or units > 999999999.999 or units <> round(units,3) then
    raise exception 'Enter a positive stock quantity with up to three decimal places.';
  end if;
  insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
  values(menu_id,stock_id,units)
  on conflict (menu_item_id,inventory_id) do update set units_per_sale = excluded.units_per_sale;
end;
$$;

create or replace function public.issue_sale_receipt(target_sale uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_role text;
  token uuid;
  print_number integer;
begin
  select public.staff_role() into actor_role from public.staff_profiles p
  where p.id = actor and p.status = 'active' for share;

  if not exists (
    select 1 from public.sales s where s.id = target_sale and (
      actor_role in ('admin','manager') or
      (actor_role in ('cashier','staff') and s.recorded_by = actor)
    )
  ) then
    raise exception 'This sale is unavailable to your account.';
  end if;

  -- The conflict update locks the existing receipt and preserves its public token.
  insert into public.sale_receipt_issues as issue(sale_id,issued_by)
  values(target_sale,actor)
  on conflict (sale_id) do update set print_count = issue.print_count + 1
  returning issue.public_token,issue.print_count into token,print_number;

  return jsonb_build_object('original',print_number = 1,'print_number',print_number,'token',token);
end;
$$;

create or replace function public.create_menu_item_with_stock(
  category bigint, item_name text, item_description text, item_price numeric, visible boolean,
  stock_unit text, opening_quantity numeric, menu_photo text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  menu_id bigint;
  item_key text := public.stock_item_match_key(item_name);
  stock public.inventory%rowtype;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' and role in ('admin','manager') and (role <> 'manager' or manager_access_enabled) for share;
  if not found then raise exception 'Manager or administrator access required.'; end if;
  if item_key is null or item_key = '' or public.stock_item_menu_key(item_name,stock_unit) is null then
    raise exception 'Enter an item name and choose a countable stock unit.';
  end if;
  if item_price is null or item_price < 0 or item_price > 9999999999.99 or item_price <> round(item_price,2) then
    raise exception 'Enter a valid menu price.';
  end if;
  if opening_quantity is null or opening_quantity < 0 or opening_quantity > 999999999.999
    or opening_quantity <> round(opening_quantity,3) then
    raise exception 'Enter a valid opening quantity.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('menu-stock:' || item_key,0));
  if exists (select 1 from public.menu_items where public.stock_item_match_key(name) = item_key) then
    raise exception 'A menu item with this name already exists. Edit it or choose a distinct name.';
  end if;

  -- The menu trigger links an existing unambiguous stock item, if present.
  insert into public.menu_items(category_id,name,description,price,available,photo_path)
  values(category,trim(item_name),coalesce(item_description,''),item_price,visible,menu_photo)
  returning id into menu_id;
  select i.* into stock from public.menu_stock_links l join public.inventory i on i.id = l.inventory_id
  where l.menu_item_id = menu_id;
  if found then
    if opening_quantity <> 0 then
      raise exception 'Matching stock already exists. Enter zero to reuse its balance, or adjust stock in Inventory.';
    end if;
    return;
  end if;

  if exists (select 1 from public.inventory i where i.archived_at is null and
    (public.stock_item_match_key(i.name) = item_key or public.stock_item_menu_key(i.name,i.unit) = item_key)) then
    raise exception 'Matching inventory needs review. Check its name and unit in Inventory before adding this menu item.';
  end if;
  perform public.create_inventory_stock(trim(item_name),trim(stock_unit),opening_quantity);
  select i.* into strict stock from public.inventory i where i.name = trim(item_name);
  insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
  values(menu_id,stock.id,1)
  on conflict do nothing;
end;
$$;

commit;
