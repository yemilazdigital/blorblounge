begin;

alter table public.table_orders
  add column taken_by uuid references public.staff_profiles(id),
  add column service_version integer not null default 1,
  add column service_note text not null default '';
grant select (taken_by) on public.table_orders to authenticated;
create index table_orders_waitstaff_queue on public.table_orders(taken_by,id desc) where taken_by is not null;

alter table public.pending_sales add column service_order_id bigint references public.table_orders(id);
create unique index pending_sales_one_table_bill on public.pending_sales(service_order_id)
  where service_order_id is not null and status <> 'cancelled';

alter table public.sale_items
  add column category_snapshot_id bigint,
  add column category_snapshot_name text,
  add column menu_group_snapshot text;
update public.sale_items i set category_snapshot_id=c.id,category_snapshot_name=c.name,menu_group_snapshot=c.menu_group
  from public.menu_items m join public.menu_categories c on c.id=m.category_id where i.menu_item_id=m.id;
update public.sale_items set menu_group_snapshot='food' where kitchen_food and menu_group_snapshot is null;

create or replace function public.kitchen_snapshot_sale() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.menu_group_snapshot is null then
    select c.id,c.name,c.menu_group into new.category_snapshot_id,new.category_snapshot_name,new.menu_group_snapshot
      from public.menu_items m join public.menu_categories c on c.id=m.category_id where m.id=new.menu_item_id;
  end if;
  new.kitchen_food := coalesce(new.menu_group_snapshot='food',false);
  return new;
end;
$$;

create function public.service_order_queue()
returns table(id bigint,table_id bigint,table_label text,waitstaff_name text,created_at timestamptz,stage text,
  items jsonb,total numeric,note text,version integer,booking_number bigint,bill_state text)
language sql stable security definer set search_path = '' as $$
  select o.id,o.table_id,t.label,p.name,o.created_at,
    case when o.status in ('served','cancelled') then o.status when o.ready_at is not null or k.stage='ready' then 'ready'
      when k.stage='preparing' then 'preparing' when o.kitchen_items='[]'::jsonb then 'drinks' else 'sent' end,
    o.items,o.total,o.service_note,o.service_version,b.booking_number,b.status
  from public.table_orders o join public.dining_tables t on t.id=o.table_id
  join public.staff_profiles p on p.id=o.taken_by
  left join public.kitchen_order_stages k on k.order_id=o.id
  left join public.pending_sales b on b.service_order_id=o.id and b.status <> 'cancelled'
  where (public.staff_role_for('sales')='server' and o.taken_by=auth.uid())
     or (public.staff_role_for('sales')='cashier' and o.status='served' and b.id is null)
  order by case when b.status='finalized' then 1 else 0 end,o.id desc limit 100
$$;

create function public.service_order_tables()
returns table(id bigint,label text)
language sql stable security definer set search_path = '' as $$
  select t.id,t.label from public.dining_tables t
    where t.active and public.staff_role_for('orders')='server' order by t.label
$$;

create function public.save_service_order(order_key uuid,table_key bigint,order_lines jsonb,order_note text,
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
    and exists(select 1 from public.menu_stock_links where menu_item_id=m.id);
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

create trigger table_order_edit_available before update of items on public.table_orders
for each row when (old.items is distinct from new.items) execute function public.check_table_order_availability();

create function public.serve_service_order(order_key bigint) returns void
language plpgsql security definer set search_path = '' as $$
declare ticket public.table_orders%rowtype;
begin
  if public.staff_role_for('orders') is distinct from 'server' then raise exception 'Choose the Waitstaff workspace.'; end if;
  select * into ticket from public.table_orders where id=order_key and taken_by=auth.uid() for update;
  if not found or ticket.status='cancelled' then raise exception 'This order is unavailable.'; end if;
  if ticket.status='served' then return; end if;
  if ticket.kitchen_items <> '[]'::jsonb and not exists (
    select 1 from public.kitchen_order_stages where order_id=order_key and stage='ready'
  ) then raise exception 'Wait for the kitchen to mark the food ready.'; end if;
  update public.table_orders set status='served',handled_by=auth.uid(),handled_at=now(),service_version=service_version+1 where id=order_key;
end;
$$;

create function public.queue_service_bill(order_key bigint,assigned_cashier uuid default null) returns bigint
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
  select w.id into roster_id from public.waitresses w where w.staff_id=ticket.taken_by and w.active;
  if not found then raise exception 'The waitstaff member needs an active roster entry.'; end if;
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
    select 1 from jsonb_to_recordset(ticket.items) line(id bigint)
    where not exists(select 1 from public.menu_stock_links l where l.menu_item_id=line.id)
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

create or replace function public.kitchen_orders(history_day date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.kitchen_require_chef();
  select coalesce(jsonb_agg(to_jsonb(queue) order by queue.created_at desc,queue.id desc),'[]'::jsonb) into result
  from (
    select o.id,o.created_at,t.label,o.kitchen_items as items,o.service_note as note,p.name as waitstaff_name,
      case when o.status in ('served','cancelled') then o.status
        when o.ready_at is not null then 'ready'
        when k.stage is not null then k.stage else 'new' end as stage
    from public.table_orders o join public.dining_tables t on t.id=o.table_id
    left join public.staff_profiles p on p.id=o.taken_by
    left join public.kitchen_order_stages k on k.order_id=o.id
    where o.kitchen_items <> '[]'::jsonb and
      (o.status in ('pending','accepted') or
        (o.created_at at time zone 'Africa/Lagos')::date=coalesce(history_day,(now() at time zone 'Africa/Lagos')::date))
  ) queue;
  return result;
end;
$$;

create or replace function public.kitchen_set_order(order_key bigint,next_stage text) returns void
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
  if next_stage='ready' and current_order.taken_by is not null then
    perform public.push_staff_notice('personal','service-food-ready','Food ready to collect',
      'Kitchen marked order #' || order_key || ' ready.','service-orders',order_key::text,current_order.taken_by);
  end if;
  if jsonb_array_length(current_order.items)=jsonb_array_length(current_order.kitchen_items) then
    update public.table_orders set status='accepted',handled_by=auth.uid(),handled_at=now(),
      ready_at=case when next_stage='ready' then now() else ready_at end
    where id=order_key;
  end if;
end;
$$;

create or replace function public.set_table_order_status(order_id bigint, next_status text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('orders'),'') not in ('admin','manager','cashier','server','staff') then
    raise exception 'Order access required.';
  end if;
  update public.table_orders
  set status = case when next_status = 'ready' then status else next_status end,
      ready_at = case when next_status = 'ready' then now() else ready_at end,
      handled_by = auth.uid(), handled_at = now()
  where id = order_id and taken_by is null and (
    (status = 'pending' and next_status in ('accepted','cancelled')) or
    (status = 'accepted' and (next_status in ('served','cancelled') or
      (next_status = 'ready' and ready_at is null)))
  );
  if not found then raise exception 'This order has already changed. Refresh the queue.'; end if;
end;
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
    and exists (select 1 from public.menu_stock_links l where l.menu_item_id=m.id);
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

drop function public.list_pending_sales();
create function public.list_pending_sales()
returns table(id uuid,booking_number bigint,cashier_name text,server_name text,waitress_id bigint,
  sale_date date,notes text,items jsonb,amount numeric,version integer,created_at timestamptz,
  updated_at timestamptz,booked_by_name text,booked_role text,service_order_id bigint)
language sql stable security definer set search_path = '' as $$
  select d.id,d.booking_number,c.name,w.name,d.waitress_id,d.sale_date,d.notes,d.items,d.amount,
    d.version,d.created_at,d.updated_at,d.booked_by_name,d.booked_role,d.service_order_id
  from public.pending_sales d
  join public.staff_profiles c on c.id = d.cashier_id
  join public.waitresses w on w.id = d.waitress_id
  where d.status = 'pending' and (
    (public.staff_role_for('sales') = 'cashier' and d.cashier_id = auth.uid())
    or (public.staff_role_for('sales') = 'server' and d.booked_role = 'server' and d.booked_by = auth.uid())
  )
  order by d.updated_at desc,d.booking_number desc
$$;

create or replace function public.finalize_pending_sale(draft_key uuid, payment_method text, expected_version integer)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  draft public.pending_sales%rowtype;
  sale_key uuid;
begin
  perform 1 from public.staff_profiles where id=auth.uid() and status='active' for share;
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can finalize a sale.';
  end if;
  select * into draft from public.pending_sales d
  where d.id=draft_key and d.cashier_id=auth.uid() for update;
  if not found then raise exception 'This sale belongs to another cashier or is unavailable.'; end if;
  if draft.status='finalized' and exists (
    select 1 from public.sales s where s.id=draft.sale_id and s.payment=payment_method
  ) then return draft.sale_id; end if;
  if draft.status <> 'pending' or draft.version is distinct from expected_version then
    raise exception 'This pending sale changed. Refresh before finalizing.';
  end if;
  perform 1 from public.shifts where staff_id=auth.uid() and clock_out is null for share;
  if not found then raise exception 'Check in before finalizing pending sales.'; end if;
  sale_key := gen_random_uuid();
  if draft.service_order_id is null then
    perform public.post_cashier_sale(sale_key,draft.waitress_id,payment_method,draft.sale_date,draft.notes,draft.items);
  else
    if payment_method is null or payment_method not in ('Cash','Transfer','POS','Other') then
      raise exception 'Choose a payment method.';
    end if;
    perform m.id from public.menu_items m
      join jsonb_to_recordset(draft.items) i(id bigint) on i.id=m.id order by m.id for share of m;
    insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes)
    values(sale_key,draft.waitress_id,auth.uid(),draft.amount,payment_method,draft.sale_date,draft.notes);
    insert into public.sale_items(sale_id,menu_item_id,item_name,unit_price,quantity,
      category_snapshot_id,category_snapshot_name,menu_group_snapshot)
    select sale_key,i.id,i.name || case when i.selling_unit is not null and i.selling_unit<>'each'
        then ' (per ' || i.selling_unit || ')' else '' end,i.unit_price,i.quantity,i.category_id,i.category_name,i.menu_group
    from jsonb_to_recordset(draft.items) i(id bigint,name text,unit_price numeric,quantity integer,
      category_id bigint,category_name text,menu_group text,selling_unit text);
  end if;
  update public.pending_sales
  set status='finalized',sale_id=sale_key,updated_at=now(),version=version+1
  where id=draft_key;
  return sale_key;
end;
$$;

create function public.transaction_scope()
returns text language sql stable security definer set search_path = '' as $$
  select case
    when public.staff_role_for(null)='chef' then 'food'
    when public.staff_role_for('sales') in ('admin','manager') or public.staff_role_for('reports') in ('admin','manager') then 'all'
    when public.staff_role_for('sales') in ('cashier','staff') then 'recorded'
    when public.staff_role_for('sales')='server' then 'served'
  end
$$;

create function public.transaction_lines(first_day date,last_day date)
returns table(sale_id uuid,business_day date,sale_number bigint,voided boolean,cashier text,
  item_id bigint,item_name text,category_id bigint,category_name text,department text,units integer,unit_price numeric)
language sql stable security definer set search_path = '' as $$
  select s.id,s.sale_date,s.sale_number,s.voided,p.name,i.menu_item_id,i.item_name,i.category_snapshot_id,
    i.category_snapshot_name,i.menu_group_snapshot,i.quantity,i.unit_price
  from public.sales s
  join public.sale_items i on i.sale_id=s.id
  left join public.staff_profiles p on p.id=s.recorded_by
  cross join (select public.transaction_scope() as access_scope) access
  where s.sale_date between first_day and last_day and (
    access.access_scope='all'
    or (access.access_scope='recorded' and s.recorded_by=auth.uid())
    or (access.access_scope='food' and i.kitchen_food)
    or (access.access_scope='served' and exists(
      select 1 from public.waitresses w where w.id=s.waitress_id and w.staff_id=auth.uid()))
  )
$$;

create function public.transaction_check_period(first_day date,last_day date) returns void
language plpgsql stable set search_path = '' as $$
begin
  if public.transaction_scope() is null then raise exception 'Transaction access required.'; end if;
  if first_day is null or last_day is null or not isfinite(first_day) or not isfinite(last_day)
    or last_day < first_day or last_day-first_day>365 then raise exception 'Choose a date range of up to 366 days.'; end if;
end;
$$;

create function public.transaction_filter_options(first_day date,last_day date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.transaction_check_period(first_day,last_day);
  return coalesce((
    select jsonb_agg(to_jsonb(options) order by options.category_name,options.item_name)
    from (select distinct l.item_id,l.item_name,l.category_id,l.category_name,l.department
      from public.transaction_lines(first_day,last_day) l) options
  ),'[]'::jsonb);
end;
$$;

create function public.filtered_menu_transactions(first_day date,last_day date,department_filter text,
  category_filter bigint,item_filter bigint,before_day date default null,before_sale uuid default null)
returns table(sale_id uuid,business_day date,sale_number bigint,voided boolean,cashier text,
  matching_total numeric,items jsonb,period_total numeric,period_units bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.transaction_check_period(first_day,last_day);
  if department_filter is null or department_filter not in ('all','food_drinks','food','drinks','shisha-vape-cigars')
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

revoke all on function public.transaction_scope(),public.transaction_lines(date,date),
  public.transaction_check_period(date,date) from public,anon,authenticated;
revoke all on function public.service_order_queue(),public.service_order_tables(),
  public.save_service_order(uuid,bigint,jsonb,text,bigint,integer),public.serve_service_order(bigint),
  public.queue_service_bill(bigint,uuid),public.transaction_filter_options(date,date),
  public.filtered_menu_transactions(date,date,text,bigint,bigint,date,uuid),public.list_pending_sales()
  from public,anon,authenticated;
grant execute on function public.service_order_queue(),public.service_order_tables(),
  public.save_service_order(uuid,bigint,jsonb,text,bigint,integer),public.serve_service_order(bigint),
  public.queue_service_bill(bigint,uuid),public.transaction_filter_options(date,date),
  public.filtered_menu_transactions(date,date,text,bigint,bigint,date,uuid),public.list_pending_sales() to authenticated;

commit;
