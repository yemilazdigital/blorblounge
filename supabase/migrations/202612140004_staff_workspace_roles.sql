begin;

alter table public.staff_profiles
  add column secondary_role text,
  add column deputy_workspace_role text,
  add constraint staff_distinct_secondary_role check (
    secondary_role is null or (secondary_role <> role and secondary_role in
      ('manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef'))
  ),
  add constraint staff_valid_deputy_workspace_role check (
    deputy_workspace_role is null or (deputy_administrator and deputy_workspace_role in
      ('manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef'))
  );

create function public.staff_workspace_roles(person public.staff_profiles) returns text[]
language sql immutable set search_path = '' as $$
  select case
    when person.status is distinct from 'active' then array[]::text[]
    when person.deputy_administrator then array['deputy_administrator',coalesce(person.deputy_workspace_role,person.role)]
    else array_remove(array[person.role,person.secondary_role],null)
  end
$$;

create function public.staff_workspace_role(person public.staff_profiles, requested text) returns text
language sql immutable set search_path = '' as $$
  select case
    when requested = any(choices) then requested
    when requested is null and cardinality(choices) = 1 then choices[1]
  end
  from (select public.staff_workspace_roles(person) as choices) allowed
$$;

create function public.requested_staff_workspace() returns text
language sql stable set search_path = '' as $$
  select substring(coalesce(nullif(current_setting('request.headers',true),'')::jsonb ->> 'x-client-info','')
    from '^bilorb-role:([a-z_]+)$')
$$;

create or replace function public.staff_role_for(permission text) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when selected = 'deputy_administrator' then 'admin'
    when selected = 'manager' and (not p.manager_access_enabled or permission = any(p.manager_access_revoked))
      then 'manager_restricted'
    else selected
  end
  from public.staff_profiles p
  cross join lateral (select public.staff_workspace_role(p,public.requested_staff_workspace()) as selected) workspace
  where p.id = auth.uid()
$$;

create or replace function public.staff_role() returns text
language sql stable security definer set search_path = '' as $$
  select public.staff_role_for(null)
$$;

create or replace function public.protect_deputy_administration() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  actor public.staff_profiles%rowtype;
  selected text;
begin
  select * into actor from public.staff_profiles where id = auth.uid();
  selected := public.staff_workspace_role(actor,public.requested_staff_workspace());
  if tg_op = 'UPDATE' then
    if (old.deputy_administrator or new.deputy_administrator) and selected is distinct from 'admin' then
      if not coalesce(selected = 'deputy_administrator' and old.id = actor.id
        and (to_jsonb(old) - 'deputy_workspace_role') = (to_jsonb(new) - 'deputy_workspace_role'),false) then
        raise exception 'Only an Administrator can change the Deputy Administrator account.';
      end if;
    end if;
    if auth.uid() is not null and old.role = 'admin' and selected is distinct from 'admin' then
      raise exception 'Only an Administrator can manage an Administrator account.';
    end if;
    if old.secondary_role is distinct from new.secondary_role and coalesce(selected,'') not in ('admin','deputy_administrator') then
      raise exception 'Administrator access required to assign a second role.';
    end if;
  end if;
  if (tg_op = 'INSERT' and new.deputy_administrator)
    or (auth.uid() is not null and new.role = 'admin' and selected is distinct from 'admin') then
    raise exception 'Only an Administrator can assign the Administrator role.';
  end if;
  return new;
end;
$$;

create function public.set_staff_secondary_role(target uuid, additional_role text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  teammate public.staff_profiles%rowtype;
  selected text;
begin
  perform 1 from public.staff_profiles where id in (auth.uid(),target) order by id for update;
  selected := public.requested_staff_workspace();
  if public.staff_role() is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  select * into teammate from public.staff_profiles where id = target and status <> 'archived';
  if not found then raise exception 'Choose a current staff account.'; end if;
  if selected = 'deputy_administrator' and (teammate.role = 'admin' or (teammate.deputy_administrator and teammate.id <> auth.uid())) then
    raise exception 'Only an Administrator can manage roles for this account.';
  end if;
  if additional_role is not null and additional_role not in
    ('manager','staff','snooker_attendant','cashier','server','cook','driver','security','bartender','chef') then
    raise exception 'Choose a valid second role.';
  end if;
  if teammate.deputy_administrator then
    update public.staff_profiles set deputy_workspace_role = nullif(additional_role,role)
    where id = target and deputy_workspace_role is distinct from nullif(additional_role,role);
  else
    if additional_role = teammate.role then raise exception 'Choose a different role.'; end if;
    update public.staff_profiles set secondary_role = additional_role
    where id = target and secondary_role is distinct from additional_role;
  end if;
end;
$$;
revoke all on function public.staff_workspace_roles(public.staff_profiles),
  public.staff_workspace_role(public.staff_profiles,text), public.requested_staff_workspace(),
  public.set_staff_secondary_role(uuid,text) from public,anon,authenticated;
grant execute on function public.set_staff_secondary_role(uuid,text) to authenticated;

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
    and public.staff_role_for('sales') in ('admin','manager','cashier','staff') for share;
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
    and public.staff_role_for('stock') in ('admin','manager') for share;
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
    and public.staff_role_for('stock') in ('admin','manager') for share;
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
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' and public.staff_role_for('menu') in ('admin','manager') for share;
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

create or replace function public.set_manager_access(target uuid, enabled boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles
  where id = auth.uid() and public.staff_role() = 'admin' and status = 'active' for share;
  if not found then raise exception 'Administrator access required.'; end if;
  if enabled is null then raise exception 'Choose whether to grant manager access.'; end if;
  perform 1 from public.staff_profiles where id = target and 'manager' in (role,secondary_role,deputy_workspace_role) and status <> 'archived' for update;
  if not found then raise exception 'Choose a current manager account.'; end if;
  update public.staff_profiles set manager_access_enabled = enabled
  where id = target and manager_access_enabled is distinct from enabled;
end;
$$;

create or replace function public.set_manager_permissions(target uuid, permissions text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  allowed text[] := public.manager_permission_keys();
  revoked text[];
begin
  perform 1 from public.staff_profiles where id in (auth.uid(),target) order by id for update;
  if public.staff_role() is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  if permissions is null or not permissions <@ allowed then raise exception 'Choose valid manager permissions.'; end if;
  select array(select key from unnest(allowed) as key where not (key = any(permissions))) into revoked;
  perform 1 from public.staff_profiles where id = target and 'manager' in (role,secondary_role,deputy_workspace_role) and status <> 'archived';
  if not found then raise exception 'Choose a current manager account.'; end if;
  update public.staff_profiles set manager_access_revoked = revoked
  where id = target and manager_access_revoked is distinct from revoked;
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
  if actor_role = 'manager' and (teammate.role in ('manager','admin') or teammate.secondary_role = 'manager' or teammate.deputy_administrator) then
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
    update public.staff_profiles set name = trim(display_name), role = job_role,
      secondary_role = nullif(secondary_role,job_role) where id = target;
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

create or replace function public.set_deputy_administrator(target uuid, expected_holder uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  holder uuid;
  chosen public.staff_profiles%rowtype;
begin
  if not exists (select 1 from public.staff_profiles
    where id = auth.uid() and role = 'admin' and public.staff_role() = 'admin' and status = 'active') then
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
    where id = auth.uid() and role = 'admin' and public.staff_role() = 'admin' and status = 'active') then
    raise exception 'Administrator access required.';
  end if;
  if target is not null then
    select * into chosen from public.staff_profiles where id = target;
    if not found or chosen.status <> 'active' or chosen.role = 'admin' then
      raise exception 'Choose an active staff account.';
    end if;
  end if;
  if holder is not distinct from target then return; end if;

  update public.staff_profiles set deputy_administrator = false, deputy_workspace_role = null where id = holder;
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
    and (public.staff_workspace_role(staff_profiles,setup ->> 'workspace_role') = 'admin'
      or (public.staff_workspace_role(staff_profiles,setup ->> 'workspace_role') = 'deputy_administrator'
        and (setup ->> 'role') <> 'admin'))
  for share;
  if not found then
    raise exception 'Admin access required.';
  end if;
  insert into public.staff_profiles(id, name, role)
  values (new.id, trim(setup ->> 'name'), setup ->> 'role');
  return new;
end;
$$;

create or replace function public.sync_waitress_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if 'server' = any(public.staff_workspace_roles(new)) then
    insert into public.waitresses (staff_id,name,active) values (new.id,new.name,true)
    on conflict (staff_id) do update set name = excluded.name, active = true
      where (waitresses.name,waitresses.active) is distinct from (excluded.name,excluded.active);
  else
    update public.waitresses set name = new.name, active = false
    where staff_id = new.id and (name is distinct from new.name or active);
  end if;
  return new;
end;
$$;

drop trigger sync_waitress_staff_profile on public.staff_profiles;
create trigger sync_waitress_staff_profile after insert or update of name,role,status,secondary_role,
  deputy_administrator,deputy_workspace_role on public.staff_profiles
for each row execute function public.sync_waitress_staff_profile();

create or replace function public.clock_in() returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active' and public.staff_role() is not null for share;
  if not found then raise exception 'Staff access required.'; end if;
  insert into public.shifts(staff_id) values (auth.uid())
    on conflict (staff_id) where clock_out is null do nothing;
end;
$$;

create function public.staff_notice_for_workspace(person public.staff_profiles, selected text, audience text, subject_staff uuid)
returns boolean language sql stable set search_path = '' as $$
  select selected is not null and case
    when audience='personal' then person.id=subject_staff
    when audience='personal_admin' then person.id=subject_staff or selected in ('admin','deputy_administrator')
    when selected in ('admin','deputy_administrator') then true
    when selected='manager' then person.manager_access_enabled and not (
      case audience when 'service_menu' then 'menu' else audience end = any(person.manager_access_revoked)
    )
    when audience='orders' then selected in ('staff','server','cashier')
    when audience='reservations' then selected in ('staff','cashier')
    when audience='service_menu' then selected in ('staff','server','cashier')
    else false
  end
$$;

create or replace function public.staff_notice_allowed(person public.staff_profiles, audience text, subject_staff uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists (select 1 from unnest(public.staff_workspace_roles(person)) as workspace(role)
    where public.staff_notice_for_workspace(person,workspace.role,audience,subject_staff))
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
    and (not on_duty or public.staff_workspace_roles(p) && array['admin','manager','deputy_administrator'] or exists (
      select 1 from public.shifts s where s.staff_id=p.id and s.clock_out is null
    ))
  order by p.id
  on conflict (recipient,audience,kind,bucket) do update
  set title=excluded.title,detail=excluded.detail,destination=excluded.destination,reference=excluded.reference,
    urgent=excluded.urgent,event_count=public.staff_notifications.event_count+1,
    updated_at=clock_timestamp(),read_at=null
$$;

create or replace function public.visible_staff_notifications() returns setof public.staff_notifications
language sql stable set search_path = '' as $$
  select n.* from public.staff_notifications n join public.staff_profiles p on p.id=n.recipient
  where p.id=auth.uid() and n.updated_at>=now()-interval '90 days'
    and public.staff_notice_for_workspace(p,public.staff_workspace_role(p,public.requested_staff_workspace()),n.audience,n.subject_staff)
$$;

create or replace function public.notify_staff_access_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  detail text;
begin
  detail := concat_ws(E'\n',
      case when old.secondary_role is distinct from new.secondary_role then
        case when new.secondary_role is null then 'Second workspace role removed.'
          else 'Second workspace role set to ' || replace(new.secondary_role,'_',' ') || '.' end end,
      case when old.deputy_administrator and new.deputy_administrator
        and old.deputy_workspace_role is distinct from new.deputy_workspace_role then
        'Deputy work role set to ' || replace(coalesce(new.deputy_workspace_role,new.role),'_',' ') || '.' end,
    case when old.role is distinct from new.role then 'Role changed to ' || replace(new.role,'_',' ') || '.' end,
    case when old.status is distinct from new.status then 'Account status changed to ' || new.status || '.' end,
    case when 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and old.manager_access_enabled is distinct from new.manager_access_enabled then
      case when new.manager_access_enabled then 'Manager access granted.' else 'Manager access revoked.' end end,
    (select 'Permissions granted: ' || string_agg(replace(key,'_',' '),', ' order by key)
      from unnest(old.manager_access_revoked) key where 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and key<>all(new.manager_access_revoked)),
    (select 'Permissions revoked: ' || string_agg(replace(key,'_',' '),', ' order by key)
      from unnest(new.manager_access_revoked) key where 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and key<>all(old.manager_access_revoked)));
  if detail<>'' then
    perform public.push_staff_notice('personal_admin','access','Staff access updated',new.name || E'\n' || detail,
      'access',new.id::text,new.id);
  end if;
  return new;
end;
$$;

drop trigger notify_staff_access_change on public.staff_profiles;
create trigger notify_staff_access_change after
update of role,status,manager_access_enabled,manager_access_revoked,secondary_role,deputy_workspace_role on public.staff_profiles
for each row execute function public.notify_staff_access_change();


create or replace function public.queue_staff_email() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  registered_email text;
  notice text;
  subject_line text;
  staff_message text;
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from auth.users where id = new.id and raw_app_meta_data ? 'bilorb_staff_setup') then
      return new;
    end if;
    subject_line := 'Welcome to the BiLORB Team Portal';
    notice := 'A staff account was created.';
    staff_message := 'Your Team Portal account is ready. Sign in at https://bilorblounge.com/staff/ with your registered email and the initial password provided by your administrator.';
  else
    notice := concat_ws(E'\n',
      case when old.secondary_role is distinct from new.secondary_role then
        case when new.secondary_role is null then 'Second workspace role removed.'
          else 'Second workspace role set to ' || replace(new.secondary_role,'_',' ') || '.' end end,
      case when old.deputy_administrator and new.deputy_administrator
        and old.deputy_workspace_role is distinct from new.deputy_workspace_role then
        'Deputy work role set to ' || replace(coalesce(new.deputy_workspace_role,new.role),'_',' ') || '.' end,
      case when (to_jsonb(old) ->> 'deputy_administrator') is distinct from (to_jsonb(new) ->> 'deputy_administrator') then
        case when to_jsonb(new) ->> 'deputy_administrator' = 'true' then 'Deputy Administrator access was granted.'
          else 'Deputy Administrator access was revoked. Previous job permissions apply again.' end end,
      case when old.status is distinct from new.status then
        case new.status when 'active' then 'Team Portal access was restored.'
          when 'suspended' then 'Team Portal access was suspended.'
          when 'archived' then 'The account was archived and Team Portal access was removed.' end end,
      case when old.role is distinct from new.role then
        format('Portal role changed from %s to %s.', replace(old.role, '_', ' '), replace(new.role, '_', ' ')) end,
      case when old.manager_access_enabled is distinct from new.manager_access_enabled and 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) then
        case when new.manager_access_enabled then 'Manager access was granted.' else 'Manager access was revoked.' end end,
      (select 'Manager permissions granted: ' || string_agg(initcap(permission), ', ' order by permission)
       from unnest(old.manager_access_revoked) as entry(permission)
       where 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and permission <> all(new.manager_access_revoked)),
      (select 'Manager permissions revoked: ' || string_agg(initcap(permission), ', ' order by permission)
       from unnest(new.manager_access_revoked) as entry(permission)
       where 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and permission <> all(old.manager_access_revoked)));
    if notice = '' then return new; end if;
    subject_line := 'BiLORB Team Portal access updated';
    staff_message := notice;
  end if;

  select email into registered_email from auth.users where id = new.id;
  if nullif(trim(registered_email), '') is not null then
    insert into public.staff_email_outbox (recipient, subject, message)
    values (registered_email, subject_line, format(E'Hello %s,\n\n%s\n\nBiLORB Lounge & Restaurant', new.name, staff_message));
  end if;
  insert into public.staff_email_outbox (recipient, subject, message)
  values ('bilorblounge@gmail.com', case when tg_op = 'INSERT' then 'New BiLORB Team Portal account' else subject_line end,
    format(E'%s\n\nStaff member: %s\nRegistered email: %s\nCurrent role: %s', notice, new.name,
      coalesce(registered_email, 'Unavailable'), replace(new.role, '_', ' ')));
  return new;
end;
$$;

revoke all on function public.staff_notice_for_workspace(public.staff_profiles,text,text,uuid) from public,anon,authenticated;

commit;
