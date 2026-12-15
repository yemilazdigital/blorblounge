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
