begin;

create table public.pending_sales (
  id uuid primary key,
  booking_number bigint generated always as identity unique,
  cashier_id uuid not null references public.staff_profiles(id),
  shift_id bigint not null references public.shifts(id),
  booked_by uuid not null references public.staff_profiles(id),
  booked_role text not null check (booked_role in ('cashier','server')),
  waitress_id bigint not null references public.waitresses(id),
  sale_date date not null,
  notes text not null check (length(notes) <= 500),
  items jsonb not null,
  amount numeric(12,2) not null check (amount > 0),
  status text not null default 'pending' check (status in ('pending','finalized','cancelled')),
  version integer not null default 1,
  sale_id uuid unique references public.sales(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.pending_sales enable row level security;
revoke all on public.pending_sales from public,anon,authenticated;
create index pending_sales_cashier on public.pending_sales(cashier_id,created_at) where status = 'pending';
create index pending_sales_booker on public.pending_sales(booked_by,created_at) where status = 'pending';

create function public.pending_sale_cashiers()
returns table(cashier_id uuid,cashier_name text,shift_id bigint,pending_count bigint)
language sql stable security definer set search_path = '' as $$
  select p.id,p.name,s.id,count(d.id)
  from public.shifts s join public.staff_profiles p on p.id = s.staff_id
  left join public.pending_sales d on d.cashier_id = p.id and d.status = 'pending'
  where s.clock_out is null and 'cashier' = any(public.staff_workspace_roles(p))
    and public.staff_role_for('sales') in ('server','cashier')
  group by p.id,p.name,s.id
  order by count(d.id),s.id
$$;

create function public.list_pending_sales()
returns table(id uuid,booking_number bigint,cashier_name text,server_name text,waitress_id bigint,
  sale_date date,notes text,items jsonb,amount numeric,version integer,created_at timestamptz,updated_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select d.id,d.booking_number,c.name,w.name,d.waitress_id,d.sale_date,d.notes,d.items,d.amount,d.version,d.created_at,d.updated_at
  from public.pending_sales d
  join public.staff_profiles c on c.id=d.cashier_id
  join public.waitresses w on w.id=d.waitress_id
  where d.status='pending' and (
    (public.staff_role_for('sales')='cashier' and d.cashier_id=auth.uid())
    or (public.staff_role_for('sales')='server' and d.booked_role='server' and d.booked_by=auth.uid())
  )
  order by d.updated_at desc,d.booking_number desc
$$;

create function public.save_pending_sale(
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
    if actor_role <> 'cashier' or draft.cashier_id <> actor then raise exception 'This sale belongs to another cashier.'; end if;
    if draft.status <> 'pending' then raise exception 'This sale is no longer pending.'; end if;
    if draft.version is distinct from expected_version then raise exception 'This pending sale changed. Refresh before editing.'; end if;
    assigned_cashier := actor;
  elsif expected_version is not null then
    raise exception 'This pending sale could not be found.';
  end if;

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

create function public.cancel_pending_sale(draft_key uuid, expected_version integer) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.pending_sales d set status='cancelled',updated_at=now(),version=version+1
  where d.id=draft_key and d.status='pending' and d.version=expected_version
    and ((public.staff_role_for('sales')='cashier' and d.cashier_id=auth.uid())
      or (public.staff_role_for('sales')='server' and d.booked_role='server' and d.booked_by=auth.uid()));
  if not found then raise exception 'This pending sale changed or is unavailable.'; end if;
end;
$$;

revoke insert (id,waitress_id,amount,payment,sale_date,notes) on public.sales from authenticated;
revoke all on function public.pending_sale_cashiers(),public.list_pending_sales(),
  public.save_pending_sale(uuid,uuid,bigint,date,text,jsonb,integer),public.cancel_pending_sale(uuid,integer)
  from public,anon,authenticated;
grant execute on function public.pending_sale_cashiers(),public.list_pending_sales(),
  public.save_pending_sale(uuid,uuid,bigint,date,text,jsonb,integer),public.cancel_pending_sale(uuid,integer) to authenticated;

create function public.post_cashier_sale(
  sale_key uuid, server_id bigint, payment_method text, business_date date, sale_notes text, items jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  previous public.sales%rowtype;
  item_count integer;
  total numeric;
  matched integer;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and public.staff_role_for('sales') = 'cashier' for share;
  if not found then raise exception 'Only a cashier can finalize a sale.'; end if;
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

-- Existing immediate checkout retains its retry behavior.
create or replace function public.record_itemised_sale(
  sale_key uuid,server_id bigint,payment_method text,business_date date,sale_notes text,items jsonb
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can finalize a sale.';
  end if;
  if exists (select 1 from public.pending_sales d where d.id=sale_key) then
    raise exception 'Finalize this sale from the pending queue.';
  end if;
  perform public.post_cashier_sale(sale_key,server_id,payment_method,business_date,sale_notes,items);
end;
$$;

create function public.finalize_pending_sale(draft_key uuid, payment_method text, expected_version integer)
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
  perform public.post_cashier_sale(sale_key,draft.waitress_id,payment_method,draft.sale_date,draft.notes,draft.items);
  update public.pending_sales
  set status='finalized',sale_id=sale_key,updated_at=now(),version=version+1
  where id=draft_key;
  return sale_key;
end;
$$;

create or replace function public.sale_ready_menu_items() returns table(menu_item_id bigint)
language sql stable security definer set search_path = '' as $$
  select distinct l.menu_item_id from public.menu_stock_links l
  join public.menu_items m on m.id=l.menu_item_id
  where m.available and public.staff_role_for('sales') in ('admin','manager','cashier','staff','server')
$$;

revoke all on function public.post_cashier_sale(uuid,bigint,text,date,text,jsonb),
  public.finalize_pending_sale(uuid,text,integer) from public,anon,authenticated;
grant execute on function public.finalize_pending_sale(uuid,text,integer) to authenticated;

commit;
