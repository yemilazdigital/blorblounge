begin;

alter table public.staff_profiles add column deputy_administrator boolean not null default false,
  add constraint deputy_administrator_eligible check (
    not deputy_administrator or (status = 'active' and role <> 'admin')
  );
create unique index staff_single_deputy_administrator on public.staff_profiles (deputy_administrator)
where deputy_administrator;

create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select case
    when deputy_administrator then 'admin'
    when role = 'manager' and not manager_access_enabled then 'manager_restricted'
    else role
  end
  from public.staff_profiles where id = auth.uid() and status = 'active'
$$;

create or replace function public.staff_role_for(permission text) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when p.deputy_administrator then 'admin'
    when p.role = 'manager' and (not p.manager_access_enabled or permission = any(p.manager_access_revoked))
      then 'manager_restricted'
    else p.role
  end
  from public.staff_profiles p where p.id = auth.uid() and p.status = 'active'
$$;

create or replace function public.set_manager_access(target uuid, enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles
  where id = auth.uid() and (role = 'admin' or deputy_administrator) and status = 'active' for share;
  if not found then raise exception 'Administrator access required.'; end if;
  if enabled is null then raise exception 'Choose whether to grant manager access.'; end if;
  perform 1 from public.staff_profiles where id = target and role = 'manager' and status <> 'archived' for update;
  if not found then raise exception 'Choose a current manager account.'; end if;
  update public.staff_profiles set manager_access_enabled = enabled
  where id = target and manager_access_enabled is distinct from enabled;
end;
$$;

create or replace function public.provision_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  setup jsonb := new.raw_app_meta_data -> 'bilorb_staff_setup';
begin
  -- Auth adds this server-only metadata, then confirms the email in
  -- the same transaction as account creation.
  if setup is null or exists (select 1 from public.staff_profiles where id = new.id) then
    return new;
  end if;
  perform 1 from public.staff_profiles
  where id = (setup ->> 'created_by')::uuid and status = 'active'
    and (role = 'admin' or (deputy_administrator and (setup ->> 'role') <> 'admin'))
  for share;
  if not found then
    raise exception 'Admin access required.';
  end if;
  insert into public.staff_profiles(id, name, role)
  values (new.id, trim(setup ->> 'name'), setup ->> 'role');
  return new;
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
    and (deputy_administrator or (role in ('admin','manager','cashier','staff') and (role <> 'manager' or public.staff_role_for('sales') = 'manager'))) for share;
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
    and (deputy_administrator or (role in ('admin','manager') and (role <> 'manager' or public.staff_role_for('stock') = 'manager'))) for share;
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
    and (deputy_administrator or (role in ('admin','manager') and (role <> 'manager' or public.staff_role_for('stock') = 'manager'))) for share;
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

create or replace function public.create_menu_item_with_stock(
  category bigint, item_name text, item_description text, item_price numeric, visible boolean,
  stock_unit text, opening_quantity numeric, menu_photo text default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  menu_id bigint;
  item_key text := public.stock_item_match_key(item_name);
  stock public.inventory%rowtype;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' and (deputy_administrator or (role in ('admin','manager') and (role <> 'manager' or public.staff_role_for('menu') = 'manager'))) for share;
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
  insert into public.inventory(name,unit,quantity)
  values (trim(item_name),trim(stock_unit),opening_quantity) returning * into stock;
  if opening_quantity > 0 then
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(stock.id,opening_quantity,opening_quantity,'Opening stock',auth.uid());
  end if;
  insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
  values(menu_id,stock.id,1)
  on conflict do nothing;
end;
$$;

create or replace function public.staff_notice_allowed(person public.staff_profiles, audience text, subject_staff uuid)
returns boolean language sql stable set search_path = '' as $$
  select person.status='active' and case
    when audience='personal' then person.id=subject_staff
    when audience='personal_admin' then person.id=subject_staff or (person.role='admin' or person.deputy_administrator)
    when (person.role='admin' or person.deputy_administrator) then true
    when person.role='manager' then person.manager_access_enabled and not (
      case audience when 'service_menu' then 'menu' else audience end = any(person.manager_access_revoked)
    )
    when audience='orders' then person.role in ('staff','server','cashier')
    when audience='reservations' then person.role in ('staff','cashier')
    when audience='service_menu' then person.role in ('staff','server','cashier')
    else false
  end
$$;

create or replace function public.push_staff_notice(
  notice_audience text, notice_kind text, notice_title text, notice_detail text, notice_destination text,
  notice_reference text default null, notice_subject uuid default null, is_urgent boolean default false,
  grouped boolean default false, on_duty boolean default false
) returns void language sql volatile security definer set search_path = '' as $$
  insert into public.staff_notifications
    (recipient,audience,subject_staff,kind,title,detail,destination,reference,urgent,bucket)
  select p.id,notice_audience,notice_subject,notice_kind,notice_title,notice_detail,notice_destination,
    notice_reference,is_urgent,case when grouped then floor(extract(epoch from clock_timestamp())/300)::bigint end
  from public.staff_profiles p
  where public.staff_notice_allowed(p,notice_audience,notice_subject)
    and (not on_duty or p.role in ('admin','manager') or p.deputy_administrator or exists (
      select 1 from public.shifts s where s.staff_id=p.id and s.clock_out is null
    ))
  order by p.id
  on conflict (recipient,audience,kind,bucket) do update
  set title=excluded.title,detail=excluded.detail,destination=excluded.destination,reference=excluded.reference,
    urgent=excluded.urgent,event_count=public.staff_notifications.event_count+1,
    updated_at=clock_timestamp(),read_at=null
$$;

-- Protect privileged accounts across account-management entry points.
create function public.protect_deputy_administration() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  actor public.staff_profiles%rowtype;
begin
  select * into actor from public.staff_profiles where id = auth.uid();
  if tg_op = 'UPDATE' then
    if (old.deputy_administrator or new.deputy_administrator)
      and (actor.role is distinct from 'admin' or actor.status is distinct from 'active') then
      raise exception 'Only an Administrator can change the Deputy Administrator account.';
    end if;
    if actor.deputy_administrator and old.role = 'admin' then
      raise exception 'Only an Administrator can manage another Administrator account.';
    end if;
  end if;
  if (tg_op = 'INSERT' and new.deputy_administrator)
    or (auth.uid() is not null and new.role = 'admin'
      and (actor.role is distinct from 'admin' or actor.status is distinct from 'active')) then
    raise exception 'Only an Administrator can assign the Administrator role.';
  end if;
  return new;
end;
$$;
revoke all on function public.protect_deputy_administration() from public, anon, authenticated;
create trigger protect_deputy_administration before insert or update on public.staff_profiles
for each row execute function public.protect_deputy_administration();

create function public.set_deputy_administrator(target uuid, expected_holder uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  holder uuid;
  chosen public.staff_profiles%rowtype;
begin
  if not exists (select 1 from public.staff_profiles
    where id = auth.uid() and role = 'admin' and status = 'active') then
    raise exception 'Administrator access required.';
  end if;

  -- Serialize seat changes, then compare the roster the administrator reviewed.
  perform pg_advisory_xact_lock(hashtextextended('bilorb.deputy_administrator',0));
  select id into holder from public.staff_profiles where deputy_administrator;
  if holder is distinct from expected_holder then
    raise exception 'Deputy access changed. Refresh Staff Accounts and try again.';
  end if;
  perform 1 from public.staff_profiles where id in (auth.uid(),holder,target) order by id for update;
  if not exists (select 1 from public.staff_profiles
    where id = auth.uid() and role = 'admin' and status = 'active') then
    raise exception 'Administrator access required.';
  end if;
  if target is not null then
    select * into chosen from public.staff_profiles where id = target;
    if not found or chosen.status <> 'active' or chosen.role = 'admin' then
      raise exception 'Choose an active staff account.';
    end if;
  end if;
  if holder is not distinct from target then return; end if;

  update public.staff_profiles set deputy_administrator = false where id = holder;
  update public.staff_profiles set deputy_administrator = true where id = target;

  if holder is not null then
    perform public.push_staff_notice('personal','deputy_access_revoked','Deputy Administrator access ended',
      'Your previous job permissions apply again.','dashboard',null,holder,true);
  end if;
  if target is not null then
    perform public.push_staff_notice('personal','deputy_access_granted','Deputy Administrator access granted',
      'You can now use the Administrator tools in the Team Portal.','dashboard',null,target,true);
  end if;
end;
$$;
revoke all on function public.set_deputy_administrator(uuid,uuid) from public, anon, authenticated;
grant execute on function public.set_deputy_administrator(uuid,uuid) to authenticated;

commit;
