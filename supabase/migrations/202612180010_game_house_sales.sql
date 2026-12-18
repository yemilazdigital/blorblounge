begin;

alter table public.menu_categories drop constraint menu_categories_menu_group_check;
alter table public.menu_categories add constraint menu_categories_menu_group_check check (menu_group in ('food','drinks','shisha-vape-cigars','games'));
alter table public.menu_items drop constraint menu_items_selling_unit_check;
alter table public.menu_items add constraint menu_items_selling_unit_check check (selling_unit in ('each','plate','bottle','can','serving','platter','coin','session'));
alter table public.menu_items add column game_kind text unique check (game_kind in ('snooker','ps5_30','ps5_60'));
alter table public.sale_items add column game_kind text check (game_kind in ('snooker','ps5_30','ps5_60'));

create or replace function public.link_matching_menu_stock(menu_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare
  item_key text;
  matching_stock bigint;
  match_count bigint;
begin
  select public.stock_item_match_key(name) into item_key from public.menu_items where id = menu_id and game_kind is null for update;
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

insert into public.menu_categories(name,menu_group) values('Games & Entertainment','games') on conflict(name) do update set menu_group=excluded.menu_group;
insert into public.menu_items(category_id,name,description,price,available,selling_unit,ordering_paused,game_kind)
select c.id,v.name,v.description,v.price,v.available,v.unit,true,v.kind from public.menu_categories c
cross join (values ('Snooker coin','One game coin',1000::numeric,true,'coin','snooker'),
 ('PS5 – 30 minutes','30-minute console session',0::numeric,false,'session','ps5_30'),
 ('PS5 – 60 minutes','60-minute console session',0::numeric,false,'session','ps5_60')) v(name,description,price,available,unit,kind)
where c.name='Games & Entertainment';

create function public.snapshot_sale_game_kind() returns trigger language plpgsql security definer set search_path='' as $$
begin select m.game_kind into new.game_kind from public.menu_items m where m.id=new.menu_item_id; return new; end;
$$;
create trigger snapshot_sale_game_kind before insert on public.sale_items for each row execute function public.snapshot_sale_game_kind();

-- Game tickets are paid services, without physical stock deduction.
create or replace function public.deduct_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  missing_name text;
  movement record;
  new_balance numeric;
  movement_id bigint;
begin
  select i.item_name into missing_name from inserted_sale_items i
  where i.game_kind is null and not exists (select 1 from public.menu_stock_links l where l.menu_item_id = i.menu_item_id)
  order by i.menu_item_id limit 1;
  if found then
    raise exception 'No stock recipe for %. Ask a manager to link it in Inventory.', missing_name;
  end if;

  insert into public.sale_stock_components(sale_id,menu_item_id,inventory_id,quantity)
  select i.sale_id,i.menu_item_id,l.inventory_id,l.units_per_sale * i.quantity
  from inserted_sale_items i join public.menu_stock_links l using (menu_item_id)
  where i.game_kind is null;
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
  select m.id from public.menu_items m
  where m.available and (m.game_kind is not null or exists(select 1 from public.menu_stock_links l where l.menu_item_id=m.id)) and public.staff_role_for('sales') in ('admin','manager','cashier','staff','server')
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
    and (m.game_kind is not null or exists (select 1 from public.menu_stock_links l where l.menu_item_id=m.id));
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

create or replace function public.filtered_menu_transactions(first_day date,last_day date,department_filter text,
  category_filter bigint,item_filter bigint,before_day date default null,before_sale uuid default null)
returns table(sale_id uuid,business_day date,sale_number bigint,voided boolean,cashier text,
  matching_total numeric,items jsonb,period_total numeric,period_units bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.transaction_check_period(first_day,last_day);
  if department_filter is null or department_filter not in ('all','food_drinks','food','drinks','shisha-vape-cigars','games')
    or (before_day is null) <> (before_sale is null) then raise exception 'Check the transaction filters.'; end if;
  return query
  with filtered as (
    select l.* from public.transaction_lines(first_day,last_day) l
    where (department_filter='all' or l.department=department_filter
      or (department_filter='food_drinks' and l.department in ('food','drinks')))
      and (category_filter is null or l.category_id=category_filter)
      and (item_filter is null or l.item_id=item_filter)
  ), sales as (
    select f.sale_id,f.business_day,f.sale_number,f.voided,f.cashier,
      sum(f.units*f.unit_price) as matching_total,sum(f.units) as unit_count,
      jsonb_agg(jsonb_build_object('name',f.item_name,'quantity',f.units,'price',f.unit_price,
        'category',f.category_name,'department',f.department) order by f.item_name) as items
    from filtered f group by f.sale_id,f.business_day,f.sale_number,f.voided,f.cashier
  ), totals as (
    select coalesce(sum(s.matching_total) filter(where not s.voided),0) as amount,
      coalesce(sum(s.unit_count) filter(where not s.voided),0)::bigint as units from sales s
  )
  select s.sale_id,s.business_day,s.sale_number,s.voided,s.cashier,s.matching_total,s.items,t.amount,t.units
    from sales s cross join totals t
    where before_day is null or (s.business_day,s.sale_id)<(before_day,before_sale)
    order by s.business_day desc,s.sale_id desc limit 51;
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
      select case when not exists (select 1 from public.sale_items i where i.sale_id=s.id and i.game_kind is null)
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

create table public.game_stations (
  id bigint generated always as identity primary key,
  name text not null unique check(length(trim(name)) between 1 and 80),
  kind text not null check(kind in ('snooker','ps5')),
  active boolean not null default true
);
insert into public.game_stations(name,kind) values('Snooker table 1','snooker'),('PS5 station 1','ps5');
create table public.game_sessions (
  id uuid primary key default gen_random_uuid(),
  station_id bigint not null references public.game_stations(id),
  started_by uuid references public.staff_profiles(id) on delete set null,
  starts_at timestamptz not null default now(),
  ends_at timestamptz,
  ended_at timestamptz,
  alerted_at timestamptz
);
create unique index game_one_open_station on public.game_sessions(station_id) where ended_at is null;
create table public.game_redemptions (
  id uuid primary key,
  session_id uuid not null references public.game_sessions(id),
  sale_id uuid not null,
  menu_item_id bigint not null,
  units integer not null check(units>0),
  created_at timestamptz not null default now(),
  foreign key(sale_id,menu_item_id) references public.sale_items(sale_id,menu_item_id) on delete cascade
);
alter table public.game_stations enable row level security;
alter table public.game_sessions enable row level security;
alter table public.game_redemptions enable row level security;
revoke all on public.game_stations,public.game_sessions,public.game_redemptions from public,anon,authenticated;

create function public.game_desk_allowed() returns boolean language sql stable security definer set search_path='' as $$
  select coalesce(public.staff_role_for('sales') in ('admin','manager','cashier','snooker_attendant'),false)
$$;
create function public.game_price_list() returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object('kind',m.game_kind,'name',m.name,'price',m.price,'unit',m.selling_unit) order by m.id),'[]'::jsonb)
  from public.menu_items m where m.game_kind is not null and m.available and m.price>0
$$;
create function public.game_desk() returns jsonb language plpgsql stable security definer set search_path='' as $$
begin
  if not public.game_desk_allowed() then raise exception 'Game House access required.'; end if;
  return jsonb_build_object(
    'stations',(select coalesce(jsonb_agg(to_jsonb(g) order by g.kind,g.name),'[]'::jsonb) from public.game_stations g),
    'prices',(select coalesce(jsonb_agg(jsonb_build_object('kind',m.game_kind,'name',m.name,'price',m.price,'available',m.available) order by m.id),'[]'::jsonb) from public.menu_items m where m.game_kind is not null),
    'tickets',(select coalesce(jsonb_agg(to_jsonb(t) order by t.created_at desc),'[]'::jsonb) from (
      select i.sale_id,i.menu_item_id,i.game_kind,i.item_name,s.sale_number,s.created_at,i.quantity-coalesce((select sum(r.units) from public.game_redemptions r where r.sale_id=i.sale_id and r.menu_item_id=i.menu_item_id),0) as remaining
      from public.sale_items i join public.sales s on s.id=i.sale_id where i.game_kind is not null and not s.voided
    ) t where t.remaining>0),
    'sessions',(select coalesce(jsonb_agg(to_jsonb(t) order by t.starts_at desc),'[]'::jsonb) from (
      select s.id,s.station_id,g.name as station_name,g.kind,s.starts_at,s.ends_at,s.ended_at
      from public.game_sessions s join public.game_stations g on g.id=s.station_id
      where s.ended_at is null or s.ended_at>now()-interval '30 days'
    ) t)
  );
end;
$$;
create function public.save_game_rate(game_type text,new_price numeric,enabled boolean) returns void language plpgsql security definer set search_path='' as $$
begin
  if public.staff_role_for('menu') is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  if new_price is null or new_price<0 or new_price>9999999999.99 or (enabled and new_price<=0) or enabled is null then raise exception 'Set a valid positive rate before publishing.'; end if;
  update public.menu_items set price=new_price,available=enabled,ordering_paused=true where game_kind=game_type;
  if not found then raise exception 'Unknown game rate.'; end if;
end;
$$;
create function public.add_game_station(station_name text,station_kind text) returns void language plpgsql security definer set search_path='' as $$
begin
  if public.staff_role_for('menu') is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  insert into public.game_stations(name,kind) values(trim(station_name),station_kind);
end;
$$;
create function public.redeem_game_ticket(request_key uuid,sale_key uuid,item_key bigint,station_key bigint,units_to_use integer,extend_session uuid default null)
returns uuid language plpgsql security definer set search_path='' as $$
declare ticket public.sale_items%rowtype; station public.game_stations%rowtype; active_session public.game_sessions%rowtype; previous public.game_redemptions%rowtype; remaining bigint; session_key uuid; minutes integer;
begin
  if not public.game_desk_allowed() then raise exception 'Game House access required.'; end if;
  if request_key is null or units_to_use is null or units_to_use<=0 then raise exception 'Choose a positive quantity.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(request_key::text,0));
  select * into previous from public.game_redemptions where id=request_key;
  if found then
    if previous.sale_id=sale_key and previous.menu_item_id=item_key and previous.units=units_to_use then return previous.session_id; end if;
    raise exception 'The ticket redemption reference was already used.';
  end if;
  perform 1 from public.sales where id=sale_key and not voided for update;
  if not found then raise exception 'A finalized, non-voided sale is required.'; end if;
  select * into ticket from public.sale_items where sale_id=sale_key and menu_item_id=item_key and game_kind is not null for update;
  if not found then raise exception 'Choose a paid game ticket.'; end if;
  select ticket.quantity-coalesce(sum(r.units),0) into remaining from public.game_redemptions r where r.sale_id=sale_key and r.menu_item_id=item_key;
  if units_to_use>remaining then raise exception 'Only % unused units remain.',remaining; end if;
  select * into station from public.game_stations where id=station_key and active for update;
  if not found or station.kind<>(case when ticket.game_kind='snooker' then 'snooker' else 'ps5' end) then raise exception 'Choose a compatible active station.'; end if;
  minutes := case ticket.game_kind when 'ps5_30' then 30*units_to_use when 'ps5_60' then 60*units_to_use else null end;
  select * into active_session from public.game_sessions where station_id=station_key and ended_at is null for update;
  if extend_session is not null then
    if active_session.id is distinct from extend_session or station.kind<>'ps5' or active_session.ends_at<=now() then raise exception 'Only an active PS5 session can be extended.'; end if;
    update public.game_sessions set ends_at=ends_at+make_interval(mins=>minutes),alerted_at=null where id=extend_session;
    session_key := extend_session;
  else
    if active_session.id is not null then
      if active_session.ends_at is null or active_session.ends_at>now() then raise exception 'This station is occupied.'; end if;
      update public.game_sessions set ended_at=active_session.ends_at where id=active_session.id;
    end if;
    insert into public.game_sessions(station_id,started_by,ends_at) values(station_key,auth.uid(),case when minutes is not null then now()+make_interval(mins=>minutes) end) returning id into session_key;
  end if;
  insert into public.game_redemptions(id,session_id,sale_id,menu_item_id,units) values(request_key,session_key,sale_key,item_key,units_to_use);
  return session_key;
end;
$$;
create function public.end_game_session(session_key uuid) returns void language plpgsql security definer set search_path='' as $$
begin
  if not public.game_desk_allowed() then raise exception 'Game House access required.'; end if;
  update public.game_sessions set ended_at=now() where id=session_key and ended_at is null;
end;
$$;
create function public.guard_redeemed_game_sale() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if exists(select 1 from public.game_redemptions where sale_id=old.id) then raise exception 'A game ticket from this sale has already been used.'; end if;
  return new;
end;
$$;
create trigger guard_redeemed_game_sale before update of voided on public.sales for each row when(not old.voided and new.voided) execute function public.guard_redeemed_game_sale();

create function public.notify_expired_game_sessions() returns void language plpgsql security definer set search_path='' as $$
declare expired record; recipient uuid;
begin
  for expired in update public.game_sessions s set alerted_at=now() where s.ended_at is null and s.ends_at<=now() and s.alerted_at is null returning s.id,s.station_id
  loop
    for recipient in select p.id from public.staff_profiles p where p.status='active'
      and 'snooker_attendant'=any(public.staff_workspace_roles(p))
    loop
      perform public.push_staff_notice('personal','game-session-ended','PS5 session expired',
        (select name from public.game_stations where id=expired.station_id)||' has reached the end of its paid time.','game-house',expired.id::text,recipient);
    end loop;
  end loop;
end;
$$;
select cron.schedule('game-house-session-expiry','* * * * *','select public.notify_expired_game_sessions()');
revoke all on function public.game_desk_allowed(),public.game_price_list(),public.game_desk(),public.save_game_rate(text,numeric,boolean),public.add_game_station(text,text),public.redeem_game_ticket(uuid,uuid,bigint,bigint,integer,uuid),public.end_game_session(uuid),public.snapshot_sale_game_kind(),public.guard_redeemed_game_sale(),public.notify_expired_game_sessions() from public,anon,authenticated;
grant execute on function public.game_price_list() to anon,authenticated;
grant execute on function public.game_desk(),public.save_game_rate(text,numeric,boolean),public.add_game_station(text,text),public.redeem_game_ticket(uuid,uuid,bigint,bigint,integer,uuid),public.end_game_session(uuid) to authenticated;

create or replace function public.order_alert_role(person public.staff_profiles,workspace text,notice public.staff_notifications)
returns boolean language sql stable set search_path = '' as $$
  select person.status='active' and workspace=any(public.staff_workspace_roles(person))
    and public.staff_shift_allows(person.id,workspace)
    and exists (select 1 from public.shifts s where s.staff_id=person.id and s.clock_out is null)
    and public.staff_notice_for_workspace(person,workspace,notice.audience,notice.subject_staff)
    and case notice.kind
      when 'table-order' then workspace in ('admin','deputy_administrator','manager','cashier','server','staff')
      when 'table-bill' then workspace in ('admin','deputy_administrator','manager','cashier','server','staff')
      when 'pending-sale' then workspace='cashier'
      when 'pending-sale-changed' then workspace in ('cashier','server')
      when 'kitchen-order' then workspace='chef'
      when 'kitchen-order-changed' then workspace='chef'
      when 'game-session-ended' then workspace='snooker_attendant'
      when 'service-food-ready' then workspace in ('server','cashier')
      else false end
$$;

create or replace function public.enqueue_staff_order_push() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind not in ('table-order','table-bill','pending-sale','pending-sale-changed',
    'kitchen-order','kitchen-order-changed','service-food-ready','game-session-ended') then return new; end if;
  insert into public.staff_order_push_outbox(endpoint,notice_id)
  select d.endpoint,new.id from public.staff_order_push_devices d join public.staff_profiles p on p.id=d.staff_id
  where d.staff_id=new.recipient and public.order_alert_role(p,d.workspace,new)
  on conflict(endpoint,notice_id) do update set retry_at=now(),lease=null,created_at=now();
  if found then
    begin
      perform public.dispatch_staff_order_push();
    exception when others then
      -- The outbox survives a temporary push transport failure.
      null;
    end;
  end if;
  return new;
end;
$$;

create or replace function public.register_staff_order_push(push_endpoint text) returns void
language plpgsql security definer set search_path = '' as $$
declare selected text;
begin
  select public.staff_workspace_role(p,public.requested_staff_workspace()) into selected
  from public.staff_profiles p where p.id=auth.uid() and p.status='active';
  if selected is null or selected not in ('admin','deputy_administrator','manager','cashier','server','staff','chef','snooker_attendant') then
    raise exception 'Choose an order-handling workspace.';
  end if;
  if length(push_endpoint)>2048 or push_endpoint !~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/[^[:space:]]+$' then
    raise exception 'This browser push service is unsupported.';
  end if;
  delete from public.staff_order_push_devices where endpoint=push_endpoint
    and (staff_id is distinct from auth.uid() or workspace is distinct from selected);
  insert into public.staff_order_push_devices(endpoint,staff_id,workspace) values(push_endpoint,auth.uid(),selected)
    on conflict(endpoint) do update set updated_at=now();
end;
$$;
commit;
