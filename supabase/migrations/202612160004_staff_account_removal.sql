begin;

create function public.require_staff_removal(target uuid) returns void
language plpgsql stable set search_path = '' as $$
begin
  if not exists(select 1 from public.staff_profiles where id=auth.uid() and role='admin' and status='active')
    or public.staff_role() is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  if target is null or target=auth.uid() then raise exception 'Choose another staff account.'; end if;
  if not exists(select 1 from public.staff_profiles where id=target and not deputy_administrator) then
    raise exception 'Choose a staff account. Revoke deputy access before removing the deputy.';
  end if;
end;
$$;

create function public.staff_removal_work(target uuid) returns jsonb
language sql stable set search_path = '' as $$
  select jsonb_build_object(
    'orders',coalesce((select jsonb_agg(o.id order by o.id) from public.table_orders o
      where o.taken_by=target and o.status in ('pending','accepted')),'[]'::jsonb),
    'served',coalesce((select jsonb_agg(o.id order by o.id) from public.table_orders o
      where o.taken_by=target and o.status='served' and not exists(
        select 1 from public.pending_sales d where d.service_order_id=o.id and d.status='finalized')),'[]'::jsonb),
    'bills',coalesce((select jsonb_agg(d.id order by d.id) from public.pending_sales d
      where d.status='pending' and (d.cashier_id=target or (d.booked_role='server' and d.booked_by=target) or exists(
        select 1 from public.waitresses w where w.id=d.waitress_id and w.staff_id=target))),'[]'::jsonb),
    'shifts',coalesce((select jsonb_agg(s.id order by s.id) from public.shifts s
      where s.staff_id=target and s.clock_out is null),'[]'::jsonb),
    'cashier_needed',exists(select 1 from public.pending_sales d where d.status='pending' and d.cashier_id=target),
    'waitstaff_needed',exists(select 1 from public.table_orders o where o.taken_by=target and
      (o.status in ('pending','accepted') or (o.status='served' and not exists(
        select 1 from public.pending_sales d where d.service_order_id=o.id and d.status='finalized'))))
      or exists(select 1 from public.pending_sales d where d.status='pending' and (d.booked_by=target and d.booked_role='server'
        or exists(select 1 from public.waitresses w where w.id=d.waitress_id and w.staff_id=target)))
  )
$$;

create function public.preview_staff_removal(target uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_staff_removal(target);
  return public.staff_removal_work(target);
end;
$$;

-- The original booking attribution is otherwise immutable. Only an administrator's
-- explicit handoff of a pending row can update it.
create or replace function public.preserve_pending_sale_booker() returns trigger
language plpgsql security definer set search_path = '' as $$
declare admin_handoff boolean;
begin
  if tg_op='INSERT' then
    select name into new.booked_by_name from public.staff_profiles where id=new.booked_by;
  else
    admin_handoff := old.status='pending' and new.status='pending'
      and public.staff_role()='admin' and exists(
        select 1 from public.staff_profiles where id=auth.uid() and role='admin' and status='active');
    if admin_handoff and new.booked_by is distinct from old.booked_by then
      select name into new.booked_by_name from public.staff_profiles where id=new.booked_by;
    else
      new.booked_by := old.booked_by;
      new.booked_by_name := old.booked_by_name;
    end if;
    new.booked_role := old.booked_role;
    if old.booked_role='server' and not coalesce(admin_handoff,false) then
      new.waitress_id := old.waitress_id;
    end if;
  end if;
  return new;
end;
$$;

create function public.remove_staff_account(target uuid,handling text,recipient uuid,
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
      if cashier_count>20 then raise exception 'The replacement cashier would exceed the 20 pending bill limit.'; end if;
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

revoke all on function public.require_staff_removal(uuid),public.staff_removal_work(uuid),
  public.preview_staff_removal(uuid),public.remove_staff_account(uuid,text,uuid,text,jsonb)
  from public,anon,authenticated;
grant execute on function public.preview_staff_removal(uuid),public.remove_staff_account(uuid,text,uuid,text,jsonb)
  to authenticated;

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

commit;
