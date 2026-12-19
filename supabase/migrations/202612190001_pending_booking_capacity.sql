-- Raise the per-cashier unpaid booking capacity, including transferred bills.
begin;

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
      and (draft.id is not null or candidate.pending_count < 50)
    order by candidate.pending_count,candidate.shift_id
    limit 1;
    if not found then
      if actor_role='cashier' then raise exception 'Check in as cashier and keep fewer than 50 pending sales before adding another.';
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
    where (assigned_cashier is null or candidate.cashier_id=assigned_cashier) and candidate.pending_count<50
    order by candidate.pending_count,candidate.shift_id limit 1;
  if not found then raise exception 'Choose a cashier on shift with fewer than 50 pending sales.'; end if;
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

create or replace function public.remove_staff_account(target uuid,handling text,recipient uuid,
  confirmed_name text,reviewed jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  person public.staff_profiles%rowtype;
  replacement public.staff_profiles%rowtype;
  work jsonb;
  moved_orders bigint[];
  served_orders bigint[];
  moved_bills uuid[];
  cashier_shift bigint;
  cashier_count integer;
  roster bigint;
  old_roster bigint;
begin
  perform public.require_staff_removal(target);
  if handling is null or handling not in ('keep','transfer','clear') then raise exception 'Choose what to do with unfinished work.'; end if;
  if handling='transfer' and (recipient is null or recipient=target) then raise exception 'Choose another active staff member.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  perform 1 from public.staff_profiles where id in (target,recipient,auth.uid()) order by id for update;
  perform public.require_staff_removal(target);
  select * into person from public.staff_profiles where id=target;
  if lower(trim(coalesce(confirmed_name,'')))<>lower(trim(person.name)) then
    raise exception 'Type the staff member''s name to confirm.';
  end if;

  work := public.staff_removal_work(target);
  select array(select value::bigint from jsonb_array_elements_text(work->'orders')) into moved_orders;
  select array(select value::bigint from jsonb_array_elements_text(work->'served')) into served_orders;
  select array(select value::uuid from jsonb_array_elements_text(work->'bills')) into moved_bills;
  perform 1 from public.table_orders where id=any(moved_orders || served_orders) order by id for update;
  perform 1 from public.pending_sales where id=any(moved_bills) order by id for update;
  if reviewed is distinct from public.staff_removal_work(target) or work is distinct from reviewed then
    raise exception 'The staff member''s open work changed. Refresh the preview before continuing.';
  end if;
  select id into old_roster from public.waitresses where staff_id=target;

  if handling='transfer' then
    select * into replacement from public.staff_profiles where id=recipient and status='active';
    if not found then raise exception 'Choose an active staff member.'; end if;

    if (work->>'waitstaff_needed')::boolean then
      select w.id into roster from public.waitresses w where w.staff_id=recipient and w.active for share;
      if not found or not ('server'=any(public.staff_workspace_roles(replacement))) then
        raise exception 'The recipient needs an active Waitstaff role to take these orders or bills.';
      end if;
    end if;
    if (work->>'cashier_needed')::boolean then
      if not ('cashier'=any(public.staff_workspace_roles(replacement))) then
        raise exception 'The recipient needs the Cashier role to take these pending bills.';
      end if;
      select s.id into cashier_shift from public.shifts s where s.staff_id=recipient and s.clock_out is null for update;
      if not found then raise exception 'The replacement cashier must check in first.'; end if;
      select count(*) into cashier_count from public.pending_sales where status='pending' and cashier_id in (recipient,target);
      if cashier_count>50 then raise exception 'The replacement cashier would exceed the 50 pending bill limit.'; end if;
    end if;

    update public.table_orders set taken_by=recipient,service_version=service_version+1
    where id=any(moved_orders || served_orders);
    update public.pending_sales d set
      cashier_id=case when d.cashier_id=target then recipient else d.cashier_id end,
      shift_id=case when d.cashier_id=target then cashier_shift else d.shift_id end,
      booked_by=case when d.booked_role='server' and d.booked_by=target then recipient else d.booked_by end,
      waitress_id=case when d.waitress_id=old_roster then roster else d.waitress_id end,
      updated_at=now(),version=d.version+1
    where d.id=any(moved_bills);
    if cardinality(moved_orders || served_orders)>0 then
      perform public.push_staff_notice('personal','staff-handoff','Table orders transferred',
        'Open table orders were assigned to you.','service-orders',null,recipient);
    end if;
    if cashier_shift is not null then
      perform public.push_staff_notice('personal','staff-handoff-bills','Pending bills transferred',
        'Pending bills were assigned to you.','pending-sales',null,recipient);
    end if;
  elsif handling='clear' then
    update public.table_orders set status='cancelled',handled_by=auth.uid(),handled_at=now(),service_version=service_version+1
    where id=any(moved_orders);
    update public.pending_sales d set status='cancelled',version=d.version+1,updated_at=now()
    where d.id=any(moved_bills);
  end if;

  if person.status<>'archived' then perform public.manage_staff_account(target,'archive'); end if;
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
    values(auth.uid(),'STAFF REMOVAL','staff_profiles',target::text,reviewed,
      jsonb_build_object('disposition',handling,'recipient',case when handling='transfer' then recipient end,'status','archived'));
end;
$$;

commit;
