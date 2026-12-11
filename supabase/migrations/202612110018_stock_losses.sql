begin;

alter table public.stock_movements
  add column loss_key uuid unique;

alter table public.payroll_entries
  add column stock_movement_id bigint unique references public.stock_movements(id),
  add constraint payroll_stock_loss_is_debt check (stock_movement_id is null or kind = 'debt');

create function public.record_stock_loss(
  loss_id uuid, stock_item bigint, missing_quantity numeric, incident_note text,
  staff_account uuid default null, approved_charge numeric default null
) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  caller_role text := public.staff_role();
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

revoke all on function public.record_stock_loss(uuid,bigint,numeric,text,uuid,numeric) from public, anon, authenticated;
grant execute on function public.record_stock_loss(uuid,bigint,numeric,text,uuid,numeric) to authenticated;

commit;
