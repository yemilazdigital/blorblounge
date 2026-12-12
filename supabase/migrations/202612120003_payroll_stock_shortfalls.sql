begin;

create function public.payroll_shortfall_stock()
returns table (id bigint, name text, unit text, quantity numeric, unit_price numeric)
language sql stable security definer set search_path = '' as $$
  select i.id,i.name,i.unit,i.quantity,
    case when count(distinct m.price) = 1 then min(m.price) end
  from public.inventory i
  left join public.menu_stock_links l on l.inventory_id = i.id and l.units_per_sale = 1
    and not exists (select 1 from public.menu_stock_links other
      where other.menu_item_id = l.menu_item_id and other.inventory_id <> l.inventory_id)
  left join public.menu_items m on m.id = l.menu_item_id and m.available and m.price > 0
  where i.archived_at is null and public.staff_role() in ('admin','manager')
  group by i.id order by i.name,i.id
$$;

create function public.payroll_stock_shortfalls()
returns table (movement_id bigint, staff_name text, recorded_by_name text, amount numeric, note text, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select e.stock_movement_id,staff.name,recorder.name,e.amount,e.note,e.created_at
  from public.payroll_entries e
  join public.staff_profiles staff on staff.id = e.staff_id
  join public.staff_profiles recorder on recorder.id = e.recorded_by
  where e.stock_movement_id is not null and public.staff_role() in ('admin','manager')
  order by e.id desc limit 100
$$;

create function public.record_payroll_stock_shortfall(
  incident_id uuid, stock_item bigint, missing_quantity numeric, incident_note text,
  staff_account uuid, quoted_unit_price numeric
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  caller_id uuid := auth.uid();
  item record;
  charge numeric;
  movement_id bigint;
  entry_note text;
begin
  if coalesce(public.staff_role(),'') not in ('admin','manager') then
    raise exception 'Manager or administrator access required.';
  end if;
  if incident_id is null or missing_quantity is null or missing_quantity <= 0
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
    and (public.staff_role() = 'admin' or role not in ('admin','manager')) for update;
  if not found then raise exception 'Choose an active staff account you can manage.'; end if;
  select * into item from public.payroll_shortfall_stock() where id = stock_item;
  if not found then raise exception 'Choose an active stock item.'; end if;
  if item.unit_price is not null and item.unit_price <> quoted_unit_price then
    raise exception 'The linked menu price changed. Reopen Payroll to review the current price.';
  end if;

  movement_id := public.record_stock_loss(incident_id,stock_item,missing_quantity,incident_note);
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

revoke all on function public.payroll_shortfall_stock(), public.payroll_stock_shortfalls(),
  public.record_payroll_stock_shortfall(uuid,bigint,numeric,text,uuid,numeric) from public, anon, authenticated;
grant execute on function public.payroll_shortfall_stock(), public.payroll_stock_shortfalls(),
  public.record_payroll_stock_shortfall(uuid,bigint,numeric,text,uuid,numeric) to authenticated;

commit;
