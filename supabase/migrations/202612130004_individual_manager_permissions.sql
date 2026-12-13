begin;

alter table public.staff_profiles
  add column manager_access_revoked text[] not null default '{}',
  add constraint manager_access_revoked_valid check (
    manager_access_revoked <@ array['sales','reservations','orders','programme','gallery','team','roster','stock','reports','audit','menu','accounts','attendance','shortfalls']::text[]
  );

create function public.staff_role_for(permission text) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when p.role = 'manager' and (not p.manager_access_enabled or permission = any(p.manager_access_revoked))
      then 'manager_restricted'
    else p.role
  end
  from public.staff_profiles p where p.id = auth.uid() and p.status = 'active'
$$;

create function public.set_manager_permissions(target uuid, permissions text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  revoked text[];
begin
  perform 1 from public.staff_profiles where id in (auth.uid(),target) order by id for update;
  if public.staff_role() is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  if permissions is null or not permissions <@ array['sales','reservations','orders','programme','gallery','team','roster','stock','reports','audit','menu','accounts','attendance','shortfalls']::text[] then
    raise exception 'Choose valid manager permissions.';
  end if;
  select array(select key from unnest(array['sales','reservations','orders','programme','gallery','team','roster','stock','reports','audit','menu','accounts','attendance','shortfalls']::text[]) as key where not (key = any(permissions))) into revoked;
  perform 1 from public.staff_profiles where id = target and role = 'manager' and status <> 'archived';
  if not found then raise exception 'Choose a current manager account.'; end if;
  update public.staff_profiles set manager_access_revoked = revoked
  where id = target and manager_access_revoked is distinct from revoked;
end;
$$;

revoke all on function public.staff_role_for(text),public.set_manager_permissions(uuid,text[]) from public,anon,authenticated;
grant execute on function public.staff_role_for(text) to anon, authenticated;
grant execute on function public.set_manager_permissions(uuid,text[]) to authenticated;

-- Stock history can show a sale reference without granting access to sales records.
create function public.stock_movement_sale_numbers(sale_ids uuid[])
returns table(id uuid,sale_number bigint)
language sql stable security definer set search_path = '' as $$
  select s.id,s.sale_number from public.sales s
  where public.staff_role_for('stock') in ('admin','manager')
    and cardinality(sale_ids) <= 100 and s.id = any(sale_ids)
    and exists (select 1 from public.stock_movements m where m.reason in ('Sale ' || s.id,'Voided sale ' || s.id))
$$;
revoke all on function public.stock_movement_sale_numbers(uuid[]) from public,anon,authenticated;
grant execute on function public.stock_movement_sale_numbers(uuid[]) to authenticated;


alter policy sales_read on public.sales using (
  public.staff_role_for('sales') in ('admin','manager')
  or (public.staff_role_for('sales') in ('cashier','staff') and recorded_by = auth.uid())
);

alter policy sales_create on public.sales with check (
  public.staff_role_for('sales') in ('admin','manager','cashier','staff')
  and recorded_by = auth.uid()
  and sale_date <= (now() at time zone 'Africa/Lagos')::date
  and exists (select 1 from public.waitresses w where w.id = waitress_id and w.active)
);

alter policy sales_void on public.sales
  using (public.staff_role_for('sales') in ('manager','admin') and not voided) with check (public.staff_role_for('sales') in ('manager','admin') and voided);

alter policy reservations_read on public.reservations
  using (public.staff_role_for('reservations') in ('admin','manager','cashier','staff'));

alter policy reservations_edit on public.reservations
  using (public.staff_role_for('reservations') in ('admin','manager','cashier','staff'))
  with check (public.staff_role_for('reservations') in ('admin','manager','cashier','staff'));

alter policy dining_tables_manage on public.dining_tables
  using (public.staff_role_for('orders') in ('admin','manager'))
  with check (public.staff_role_for('orders') in ('admin','manager'));

alter policy table_orders_read on public.table_orders
  using (public.staff_role_for('orders') in ('admin','manager','cashier','server','staff'));

alter policy table_bill_staff_read on public.table_bill_requests
using (public.staff_role_for('orders') in ('admin','manager','cashier','server','staff'));

alter policy read_weekly_programme on public.weekly_programme
  using (published or public.staff_role_for('programme') in ('admin','manager'));

alter policy edit_weekly_programme on public.weekly_programme
  using (public.staff_role_for('programme') in ('admin','manager'))
  with check (public.staff_role_for('programme') in ('admin','manager'));

alter policy remove_gallery_photo on public.gallery_photos
  using (public.staff_role_for('gallery') in ('admin','manager'));

alter policy upload_gallery_media on storage.objects
  with check (bucket_id = 'gallery-media' and public.staff_role_for('gallery') in ('admin','manager')
    and name ~ '^[0-9a-f-]{36}\.webp$');

alter policy list_gallery_media on storage.objects
  using (bucket_id = 'gallery-media' and public.staff_role_for('gallery') in ('admin','manager'));

alter policy clean_up_gallery_media on storage.objects
  using (bucket_id = 'gallery-media' and public.staff_role_for('gallery') in ('admin','manager')
    and not exists (select 1 from public.gallery_photos where image_path = name));

alter policy read_job_logs on public.job_logs
  using (public.staff_role_for('team') in ('admin','manager') or (public.staff_role_for('team') is not null and staff_id = auth.uid()));

alter policy waitresses_add on public.waitresses with check (public.staff_role_for('roster') in ('manager','admin'));

alter policy waitresses_edit on public.waitresses
  using (staff_id is null and public.staff_role_for('roster') in ('manager','admin'))
  with check (staff_id is null and public.staff_role_for('roster') in ('manager','admin'));

alter policy inventory_read on public.inventory using (public.staff_role_for('stock') in ('manager','admin'));

alter policy inventory_add on public.inventory with check (public.staff_role_for('stock') in ('manager','admin'));

alter policy stock_read on public.stock_movements using (public.staff_role_for('stock') in ('manager','admin'));

alter policy menu_stock_links_read on public.menu_stock_links
  using (public.staff_role_for('stock') in ('admin','manager'));

alter policy inventory_photo_read on storage.objects
  using (bucket_id = 'inventory-media' and public.staff_role_for('stock') in ('admin','manager'));

alter policy inventory_photo_upload on storage.objects
  with check (bucket_id = 'inventory-media' and public.staff_role_for('stock') in ('admin','manager')
    and name ~ '^[0-9a-f-]{36}\.webp$');

alter policy inventory_photo_cleanup on storage.objects
  using (bucket_id = 'inventory-media' and public.staff_role_for('stock') in ('admin','manager')
    and not exists (select 1 from public.inventory i where i.photo_path = objects.name));

alter policy audit_read on public.audit_log using (public.staff_role_for('audit') in ('manager','admin'));

alter policy categories_admin on public.menu_categories
  with check (public.staff_role_for('menu') in ('admin','manager'));

alter policy items_public on public.menu_items
  using (available or public.staff_role_for('menu') in ('admin','manager'));

alter policy upload_menu_media on storage.objects
  with check (bucket_id = 'menu-media' and public.staff_role_for('menu') in ('admin','manager')
    and name ~ '^[0-9a-f-]{36}\.(jpg|png|webp)$');

alter policy shifts_read on public.shifts using (
  public.staff_role_for('attendance') in ('admin','manager') or (public.staff_role_for('attendance') is not null and staff_id = auth.uid())
);

alter policy waitresses_read on public.waitresses using (
  public.staff_role() in ('admin','cashier','staff')
  or public.staff_role_for('sales') = 'manager' or public.staff_role_for('roster') = 'manager'
);
alter policy profiles_read on public.staff_profiles using (
  id = auth.uid() or public.staff_role() = 'admin'
  or (public.staff_role() = 'manager' and exists (
    select 1 from unnest(array['accounts','team','attendance','sales','audit','reports','shortfalls']) as feature
    where public.staff_role_for(feature) = 'manager'
  ))
);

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
    and role in ('admin','manager','cashier','staff') and (role <> 'manager' or public.staff_role_for('sales') = 'manager') for share;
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

create or replace function public.issue_sale_receipt(target_sale uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_role text;
  token uuid;
  print_number integer;
begin
  select public.staff_role_for('sales') into actor_role from public.staff_profiles p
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

create or replace function public.sale_ready_menu_items() returns table(menu_item_id bigint)
language sql stable security definer set search_path = '' as $$
  select distinct l.menu_item_id from public.menu_stock_links l
  join public.menu_items m on m.id = l.menu_item_id
  where m.available and public.staff_role_for('sales') in ('admin','manager','cashier','staff')
$$;

create or replace function public.order_table_labels()
returns table (id bigint,label text) language sql stable security definer set search_path = '' as $$
  select t.id,t.label from public.dining_tables t
  where public.staff_role_for('orders') in ('admin','manager','cashier','server','staff')
$$;

create or replace function public.set_table_order_status(order_id bigint, next_status text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('orders'),'') not in ('admin','manager','cashier','server','staff') then
    raise exception 'Order access required.';
  end if;
  update public.table_orders set status = next_status,handled_by = auth.uid(),handled_at = now()
  where id = order_id and (
    (status = 'pending' and next_status in ('accepted','cancelled')) or
    (status = 'accepted' and next_status in ('served','cancelled'))
  );
  if not found then raise exception 'This order has already changed. Refresh the queue.'; end if;
end;
$$;

create or replace function public.handle_table_bill(bill_id bigint)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('orders'),'') not in ('admin','manager','cashier','server','staff') then
    raise exception 'Bill request access required.';
  end if;
  update public.table_bill_requests set handled_at = now(),handled_by = auth.uid()
  where id = bill_id and handled_at is null;
end;
$$;

create or replace function public.add_gallery_photo(photo_path text, photo_description text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  open_slot smallint;
begin
  if coalesce(public.staff_role_for('gallery'), '') not in ('admin','manager') then
    raise exception 'Only admins and managers can upload gallery photos.';
  end if;
  -- Serialize slot assignment so concurrent uploads cannot overfill the gallery.
  lock table public.gallery_photos in share row exclusive mode;
  if exists (select 1 from public.gallery_photos where image_path = photo_path) then
    return;
  end if;
  select candidate into open_slot
  from generate_series(1,20) as candidate
  where not exists (select 1 from public.gallery_photos where slot = candidate)
  order by candidate limit 1;
  if open_slot is null then
    raise exception 'The gallery is full. Remove a photo before adding another.';
  end if;
  if not exists (select 1 from storage.objects where bucket_id = 'gallery-media' and name = photo_path
    and owner_id = auth.uid()::text) then
    raise exception 'The uploaded image could not be found.';
  end if;
  insert into public.gallery_photos(slot,image_path,description)
  values (open_slot,photo_path,trim(photo_description));
end;
$$;

create or replace function public.save_inventory_item(item bigint, item_name text, item_unit text,
  image_path text default null, remove_photo boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory%rowtype;
begin
  if coalesce(public.staff_role_for('stock'),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  if image_path is not null and not exists (
    select 1 from storage.objects where bucket_id = 'inventory-media' and name = image_path
  ) then raise exception 'Upload an inventory photo before saving.'; end if;

  if item is null then
    insert into public.inventory(name,unit,photo_path) values(trim(item_name),trim(item_unit),image_path);
    return;
  end if;
  select * into previous from public.inventory where id = item and archived_at is null for update;
  if not found then raise exception 'Choose an active inventory item.'; end if;
  if trim(item_unit) <> previous.unit and (previous.quantity <> 0
      or exists (select 1 from public.menu_stock_links where inventory_id = item)
      or exists (select 1 from public.stock_movements where item_id = item)) then
    raise exception 'The stock unit is already in use. Create a new item if you need a different unit.';
  end if;
  update public.inventory set name = trim(item_name), unit = trim(item_unit),
    photo_path = case when image_path is not null then image_path
      when remove_photo then null else previous.photo_path end
  where id = item;
end;
$$;

create or replace function public.remove_inventory_item(item bigint, restore boolean default false)
returns text language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory%rowtype;
begin
  if coalesce(public.staff_role_for('stock'),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  select * into previous from public.inventory where id = item for update;
  if not found then raise exception 'Inventory item not found.'; end if;
  if restore then
    update public.inventory set archived_at = null where id = item and archived_at is not null;
    return 'restored';
  end if;
  if previous.archived_at is not null then return 'archived'; end if;
  if exists (select 1 from public.menu_stock_links where inventory_id = item) then
    raise exception 'Update or remove this item’s menu stock links before deleting it.';
  end if;
  if previous.quantity <> 0
      or exists (select 1 from public.stock_movements where item_id = item)
      or exists (select 1 from public.sale_items where inventory_id = item) then
    update public.inventory set archived_at = now() where id = item;
    return 'archived';
  end if;
  insert into public.audit_log(actor,action,entity,record_id,before_record)
  values(auth.uid(),'DELETE','inventory',item::text,to_jsonb(previous));
  delete from public.inventory where id = item;
  return 'deleted';
end;
$$;

create or replace function public.adjust_stock(item bigint, change numeric, note text) returns void
language plpgsql security definer set search_path = '' as $$
declare new_balance numeric(12,3);
begin
  if coalesce(public.staff_role_for('stock'),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  update public.inventory set quantity = quantity + round(change,3)
    where id = item and archived_at is null and quantity + round(change,3) >= 0 returning quantity into new_balance;
  if not found then raise exception 'Choose an active item with enough stock for the adjustment.'; end if;
  insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values (item,round(change,3),new_balance,trim(note),auth.uid());
end;
$$;

create or replace function public.create_inventory_stock(item_name text, item_unit text, opening_quantity numeric, image_path text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare stock_id bigint;
begin
  if coalesce(public.staff_role_for('stock'),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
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

create or replace function public.set_stock_reorder_level(item bigint, level numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager') and (role <> 'manager' or public.staff_role_for('stock') = 'manager') for share;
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
    and role in ('admin','manager') and (role <> 'manager' or public.staff_role_for('stock') = 'manager') for share;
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

create or replace function public.record_stock_loss(
  loss_id uuid, stock_item bigint, missing_quantity numeric, incident_note text,
  staff_account uuid default null, approved_charge numeric default null
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  caller_role text := public.staff_role_for('stock');
  movement public.stock_movements%rowtype;
  charge public.payroll_entries%rowtype;
  remaining numeric(12,3);
  item_name text;
  movement_id bigint;
begin
  if coalesce(caller_role,'') not in ('manager','admin') then
    raise exception 'Manager or administrator access required.';
  end if;
  if loss_id is null or missing_quantity is null or missing_quantity <= 0
      or missing_quantity > 999999999.999 or missing_quantity <> round(missing_quantity,3) then
    raise exception 'Enter a positive missing quantity with up to three decimal places.';
  end if;
  if incident_note is null or length(trim(incident_note)) not between 1 and 200 then
    raise exception 'Enter an incident description or reference.';
  end if;
  if staff_account is not null or approved_charge is not null then
    if caller_role <> 'admin' then raise exception 'Only administrators can record payroll charges.'; end if;
    if staff_account is null or approved_charge is null or approved_charge <= 0
        or approved_charge > 9999999999.99 or approved_charge <> round(approved_charge,2) then
      raise exception 'Choose a staff member and enter a positive approved amount with up to two decimal places.';
    end if;
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(loss_id::text,0));
  select * into movement from public.stock_movements where loss_key = loss_id;
  if found then
    select * into charge from public.payroll_entries where stock_movement_id = movement.id;
    if movement.actor is distinct from auth.uid() or movement.item_id is distinct from stock_item
        or movement.delta is distinct from -missing_quantity or movement.reason is distinct from trim(incident_note)
        or charge.staff_id is distinct from staff_account or charge.amount is distinct from approved_charge then
      raise exception 'This submission already recorded a different incident. Refresh Stock Management before recording another loss.';
    end if;
    return movement.id;
  end if;

  if staff_account is not null then
    -- Use the same staff lock as the payroll payment and repayment functions.
    perform 1 from public.staff_profiles where id = staff_account and status <> 'archived' for update;
    if not found then raise exception 'Choose a current staff account.'; end if;
  end if;
  update public.inventory set quantity = quantity - missing_quantity
    where id = stock_item and archived_at is null and quantity >= missing_quantity
    returning quantity, name into remaining, item_name;
  if not found then raise exception 'Choose an active stock item with enough quantity on hand.'; end if;

  insert into public.stock_movements(item_id,delta,balance,reason,actor,loss_key)
    values (stock_item,-missing_quantity,remaining,trim(incident_note),auth.uid(),loss_id)
    returning id into movement_id;
  if staff_account is not null then
    insert into public.payroll_entries(staff_id,recorded_by,kind,amount,note,stock_movement_id)
      values (staff_account,auth.uid(),'debt',approved_charge,
        'Missing stock · ' || item_name || ' · ' || trim(incident_note),movement_id);
  end if;
  return movement_id;
end;
$$;

create or replace function public.daily_report(day date) returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  if coalesce(public.staff_role_for('reports'),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  select jsonb_build_object(
    'revenue',coalesce(sum(amount) filter (where not voided),0),
    'sales',count(*) filter (where not voided),
    'voids',count(*) filter (where voided),
    'reservations',(select count(*) from public.reservations where visit_date = day and status = 'confirmed'),
    'shifts',(select count(*) from public.shifts where (clock_in at time zone 'Africa/Lagos')::date = day),
    'waitresses',(select coalesce(jsonb_agg(to_jsonb(t) order by t.revenue desc), '[]'::jsonb) from
      (select w.name,count(*) as sales,sum(s.amount) as revenue from public.sales s join public.waitresses w on w.id=s.waitress_id
       where s.sale_date=day and not s.voided group by w.id,w.name) t))
  into result from public.sales where sale_date = day;
  return result;
end
$$;

create or replace function public.staff_activity_report(target uuid, start_day date, end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  result jsonb;
  range_start timestamptz;
  range_end timestamptz;
begin
  if coalesce(public.staff_role_for('reports'),'') not in ('manager','admin') then
    raise exception 'Manager access required.';
  end if;
  if start_day is null or end_day is null or not isfinite(start_day) or not isfinite(end_day) or start_day > end_day then
    raise exception 'Choose a valid date range.';
  end if;
  if end_day - start_day >= 366 then
    raise exception 'Choose up to 366 days for an individual staff report.';
  end if;
  if not exists (select 1 from public.staff_profiles p where p.id = target) then
    raise exception 'Choose a staff member.';
  end if;
  range_start := start_day::timestamp at time zone 'Africa/Lagos';
  range_end := (end_day + 1)::timestamp at time zone 'Africa/Lagos';

  with sales_by_day as (
    select s.sale_date as day,
      count(*) filter (where w.staff_id = target and not s.voided) as served,
      coalesce(sum(s.amount) filter (where w.staff_id = target and not s.voided),0) as served_value,
      count(*) filter (where s.recorded_by = target and not s.voided) as recorded,
      coalesce(sum(s.amount) filter (where s.recorded_by = target and not s.voided),0) as recorded_value,
      count(*) filter (where s.voided) as voided
    from public.sales s join public.waitresses w on w.id = s.waitress_id
    where s.sale_date between start_day and end_day and (w.staff_id = target or s.recorded_by = target)
    group by s.sale_date
  ), shifts_in_range as (
    select h.id,h.clock_in,h.clock_out
    from public.shifts h
    where h.staff_id = target and h.clock_in < range_end
      and (h.clock_out > range_start or h.clock_in >= range_start or h.clock_out is null)
  ), shift_details as (
    select h.id,h.clock_in,h.clock_out,
      case when h.clock_out is not null then
        extract(epoch from least(h.clock_out,range_end) - greatest(h.clock_in,range_start))/3600
      end as hours
    from shifts_in_range h
  ), logs_by_day as (
    select (l.created_at at time zone 'Africa/Lagos')::date as day, count(*) as work_logs
    from public.job_logs l
    where l.staff_id = target and l.created_at >= range_start and l.created_at < range_end
    group by 1
  ), days as (
    select start_day + n as day,
      (start_day + n)::timestamp at time zone 'Africa/Lagos' as day_start,
      (start_day + n + 1)::timestamp at time zone 'Africa/Lagos' as day_end
    from generate_series(0,end_day - start_day) n
  ), shifts_by_day as (
    select d.day, count(*) filter (where h.clock_in >= d.day_start) as shifts,
      coalesce(sum(extract(epoch from least(h.clock_out,d.day_end) - greatest(h.clock_in,d.day_start))/3600)
        filter (where h.clock_out is not null),0) as hours
    from days d join shifts_in_range h on h.clock_in < d.day_end
      and (h.clock_out > d.day_start or h.clock_in >= d.day_start)
    group by d.day
  ), daily as (
    select d.day, coalesce(s.served,0) as served, coalesce(s.served_value,0) as served_value,
      coalesce(s.recorded,0) as recorded, coalesce(s.recorded_value,0) as recorded_value,
      coalesce(s.voided,0) as voided, coalesce(h.shifts,0) as shifts, coalesce(h.hours,0) as hours,
      coalesce(l.work_logs,0) as work_logs
    from days d left join sales_by_day s using (day)
    left join shifts_by_day h using (day) left join logs_by_day l using (day)
    where s.day is not null or h.day is not null or l.day is not null
  )
  select jsonb_build_object(
    'served',coalesce(sum(served),0), 'served_value',coalesce(sum(served_value),0),
    'recorded',coalesce(sum(recorded),0), 'recorded_value',coalesce(sum(recorded_value),0),
    'voided',coalesce(sum(voided),0), 'shifts',coalesce(sum(shifts),0),
    'hours',round(coalesce(sum(hours),0),2), 'work_logs',coalesce(sum(work_logs),0),
    'daily',coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object('hours',round(d.hours,2)) order by d.day),'[]'::jsonb),
    'shift_details',(select coalesce(jsonb_agg(
      jsonb_build_object('clock_in',h.clock_in,'clock_out',h.clock_out,'hours',round(h.hours,2))
      order by h.clock_in desc,h.id desc),'[]'::jsonb) from shift_details h)
  ) into result from daily d;
  return result;
end;
$$;

create or replace function public.shift_close_summary(business_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('reports'),'') not in ('admin','manager') then
    raise exception 'Manager or administrator access required.';
  end if;
  return jsonb_build_object(
    'payments', coalesce((
      select jsonb_object_agg(payment,amount) from (
        select payment,sum(amount) as amount from public.sales
        where sale_date = business_day and not voided group by payment
      ) totals
    ),'{}'::jsonb),
    'voids',(select count(*) from public.sales where sale_date = business_day and voided),
    'losses',(select count(*) from public.stock_movements where loss_key is not null
      and created_at >= (business_day::timestamp at time zone 'Africa/Lagos')
      and created_at < ((business_day + 1)::timestamp at time zone 'Africa/Lagos')),
    'recent_losses',coalesce((
      select jsonb_agg(to_jsonb(loss) order by loss.created_at desc,loss.id desc)
      from (
        select m.id,i.name,i.unit,-m.delta as quantity,m.reason,m.created_at
        from public.stock_movements m join public.inventory i on i.id = m.item_id
        where m.loss_key is not null
          and m.created_at >= (business_day::timestamp at time zone 'Africa/Lagos')
          and m.created_at < ((business_day + 1)::timestamp at time zone 'Africa/Lagos')
        order by m.created_at desc,m.id desc limit 10
      ) loss
    ),'[]'::jsonb),
    'orders',(select count(*) from public.table_orders where status in ('pending','accepted')),
    'bills',(select count(*) from public.table_bill_requests where handled_at is null)
  );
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
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' and role in ('admin','manager') and (role <> 'manager' or public.staff_role_for('menu') = 'manager') for share;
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

create or replace function public.menu_order_states()
returns table (id bigint,name text,ordering_paused boolean,sold_out boolean)
language sql stable security definer set search_path = '' as $$
  select m.id,m.name,m.ordering_paused,exists (
    select 1 from public.menu_stock_links l
    join public.inventory i on i.id = l.inventory_id
    where l.menu_item_id = m.id and (i.archived_at is not null or i.quantity < l.units_per_sale)
  )
  from public.menu_items m
  where m.available or public.staff_role_for('menu') in ('admin','manager')
  order by m.name,m.id
$$;

create or replace function public.set_menu_ordering_pause(menu_id bigint, paused boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('menu'),'') not in ('admin','manager') then
    raise exception 'Manager or administrator access required.';
  end if;
  update public.menu_items set ordering_paused = paused where id = menu_id;
  if not found then raise exception 'Menu item unavailable.'; end if;
end;
$$;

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
  select public.staff_role_for('accounts') into actor_role from public.staff_profiles where id = auth.uid() and status = 'active';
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

create or replace function public.payroll_shortfall_stock()
returns table (id bigint, name text, unit text, quantity numeric, unit_price numeric)
language sql stable security definer set search_path = '' as $$
  select i.id,i.name,i.unit,i.quantity,
    case when count(distinct m.price) = 1 then min(m.price) end
  from public.inventory i
  left join public.menu_stock_links l on l.inventory_id = i.id and l.units_per_sale = 1
    and not exists (select 1 from public.menu_stock_links other
      where other.menu_item_id = l.menu_item_id and other.inventory_id <> l.inventory_id)
  left join public.menu_items m on m.id = l.menu_item_id and m.available and m.price > 0
  where i.archived_at is null and public.staff_role_for('shortfalls') in ('admin','manager')
  group by i.id order by i.name,i.id
$$;

create or replace function public.payroll_stock_shortfalls()
returns table (movement_id bigint, staff_name text, recorded_by_name text, amount numeric, note text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select e.stock_movement_id,staff.name,recorder.name,e.amount,e.note,e.created_at
  from public.payroll_entries e
  join public.staff_profiles staff on staff.id = e.staff_id
  join public.staff_profiles recorder on recorder.id = e.recorded_by
  where e.stock_movement_id is not null and public.staff_role_for('shortfalls') in ('admin','manager')
  order by e.id desc limit 100
$$;

create or replace function public.record_payroll_stock_shortfall(
  incident_id uuid, stock_item bigint, missing_quantity numeric, incident_note text,
  staff_account uuid, quoted_unit_price numeric
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
  item record;
  charge numeric;
  movement_id bigint;
  item_balance numeric(12,3);
  entry_note text;
begin
  if coalesce(public.staff_role_for('shortfalls'),'') not in ('admin','manager') then
    raise exception 'Manager or administrator access required.';
  end if;
  if incident_id is null or missing_quantity is null or missing_quantity <= 0 or missing_quantity <> round(missing_quantity,3)
      or missing_quantity > 999999999.999 or missing_quantity <> round(missing_quantity,3)
      or quoted_unit_price is null or quoted_unit_price <= 0
      or quoted_unit_price > 9999999999.99 or quoted_unit_price <> round(quoted_unit_price,2)
      or incident_note is null or length(trim(incident_note)) not between 1 and 200 then
    raise exception 'Enter a valid quantity, approved unit price and incident reason.';
  end if;
  charge := round(missing_quantity * quoted_unit_price,2);
  if charge <= 0 or charge > 9999999999.99 then raise exception 'The shortfall total is outside the allowed range.'; end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(incident_id::text,0));
  select m.id into movement_id from public.stock_movements m
    join public.payroll_entries e on e.stock_movement_id = m.id
    where m.loss_key = incident_id and m.actor = caller_id and m.item_id = stock_item
      and m.delta = -missing_quantity and m.reason = trim(incident_note)
      and e.staff_id = staff_account and e.amount = charge;
  if found then return movement_id; end if;
  if exists (select 1 from public.stock_movements where loss_key = incident_id) then
    raise exception 'This submission already recorded a shortfall. Reopen Payroll before recording another.';
  end if;

  perform 1 from public.staff_profiles where id = staff_account and status = 'active'
    and (public.staff_role_for('shortfalls') = 'admin' or role not in ('admin','manager')) for update;
  if not found then raise exception 'Choose an active staff account you can manage.'; end if;
  select * into item from public.payroll_shortfall_stock() where id = stock_item;
  if not found then raise exception 'Choose an active stock item.'; end if;
  if item.unit_price is not null and item.unit_price <> quoted_unit_price then
    raise exception 'The linked menu price changed. Reopen Payroll to review the current price.';
  end if;

  update public.inventory set quantity = quantity - missing_quantity
  where id = stock_item and archived_at is null and quantity >= missing_quantity
  returning quantity into item_balance;
  if not found then raise exception 'Choose an active stock item with enough quantity on hand.'; end if;
  insert into public.stock_movements(item_id,delta,balance,reason,actor,loss_key)
  values(stock_item,-missing_quantity,item_balance,trim(incident_note),caller_id,incident_id)
  returning id into movement_id;
  entry_note := 'Missing stock · ' || item.name || ' · ' || trim_scale(missing_quantity)::text ||
    ' ' || item.unit || ' × NGN ' || round(quoted_unit_price,2)::text || ' · ' || trim(incident_note);
  insert into public.payroll_entries (staff_id,recorded_by,kind,amount,note,stock_movement_id)
    values (staff_account,caller_id,'debt',charge,entry_note,movement_id);

  if staff_account <> caller_id then
    perform public.send_staff_message(array[staff_account],'Stock shortfall #' || movement_id,
      entry_note || ' · Total: NGN ' || charge ||
      '. See Payroll for the recorded balance. Contact management if you need to discuss this entry.');
  end if;
  return movement_id;
end;
$$;

-- Earlier deployments may already have the business report RPC.
do $$
begin
  if to_regprocedure('public.business_report(date,date)') is not null then
    execute 'alter function public.business_report(date,date) rename to business_report_internal';
    execute 'revoke all on function public.business_report_internal(date,date) from public,anon,authenticated';
    execute $definition$
      create function public.business_report(start_day date,end_day date)
      returns jsonb language plpgsql stable security definer set search_path = '' as $body$
      begin
        if coalesce(public.staff_role_for('reports'),'') not in ('admin','manager') then
          raise exception 'Business Reports access required.';
        end if;
        return public.business_report_internal(start_day,end_day)::jsonb;
      end;
      $body$
    $definition$;
    execute 'revoke all on function public.business_report(date,date) from public,anon,authenticated';
    execute 'grant execute on function public.business_report(date,date) to authenticated';
  end if;
end;
$$;

commit;
