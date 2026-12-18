begin;

-- Reuse the existing bell, voice polling and device push delivery for actual booking edits.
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
      when 'service-food-ready' then workspace in ('server','cashier')
      else false end
$$;

create or replace function public.enqueue_staff_order_push() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind not in ('table-order','table-bill','pending-sale','pending-sale-changed',
    'kitchen-order','kitchen-order-changed','service-food-ready') then return new; end if;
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

create function public.notify_pending_booking_edit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  editor uuid := auth.uid();
  booking_ref text := 'BL-P-' || lpad(new.booking_number::text,greatest(6,length(new.booking_number::text)),'0');
  edit_detail text := booking_ref || ' was updated. Open the pending booking to review the latest items and total.';
begin
  if old.status <> 'pending' or new.status <> 'pending' then return new; end if;
  if row(new.items,new.notes,new.waitress_id,new.cashier_id,new.sale_date)
    is not distinct from row(old.items,old.notes,old.waitress_id,old.cashier_id,old.sale_date) then return new; end if;
  if new.cashier_id is distinct from editor then
    perform public.push_staff_notice('personal','pending-sale-changed','Pending booking updated',edit_detail,
      'pending-sales',new.id::text,new.cashier_id);
  end if;
  if new.booked_role='server' and new.booked_by is distinct from editor and new.booked_by <> new.cashier_id then
    perform public.push_staff_notice('personal','pending-sale-changed','Pending booking updated',edit_detail,
      'pending-sales',new.id::text,new.booked_by);
  end if;
  return new;
end;
$$;
create trigger notify_pending_booking_edit after update of items,notes,waitress_id,cashier_id,sale_date on public.pending_sales
for each row execute function public.notify_pending_booking_edit();

-- Alert the kitchen on changed food quantities, added food and removal of the final food item.
create or replace function public.snapshot_pending_kitchen_items() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  chef_id uuid;
  notice_kind text := 'kitchen-order';
  notice_title text := 'New kitchen booking';
  notice_detail text;
  booking_ref text := 'BL-P-' || lpad(new.booking_number::text,greatest(6,length(new.booking_number::text)),'0');
begin
  if new.service_order_id is not null then return new; end if;
  if tg_op='UPDATE' and new.items is not distinct from old.items then return new; end if;
  new.kitchen_items := public.kitchen_food_lines(new.items);
  if tg_op='UPDATE' and new.kitchen_items is not distinct from old.kitchen_items then return new; end if;
  new.kitchen_stage := 'new';
  if tg_op='UPDATE' then
    notice_kind := 'kitchen-order-changed';
    notice_title := 'Kitchen booking updated';
  end if;
  if new.kitchen_items='[]'::jsonb then
    if tg_op='INSERT' then return new; end if;
    notice_detail := booking_ref || ' no longer contains food. Stop preparing this booking.';
  else
    notice_detail := booking_ref || ' has food waiting in the kitchen queue. Review the latest items.';
  end if;
  if new.status='pending' then
    for chef_id in select p.id from public.staff_profiles p where p.status='active'
      and 'chef'=any(public.staff_workspace_roles(p)) order by p.id
    loop
      perform public.push_staff_notice('personal',notice_kind,notice_title,notice_detail,
        'kitchen-orders',new.id::text,chef_id);
    end loop;
  end if;
  return new;
end;
$$;
revoke all on function public.notify_pending_booking_edit() from public,anon,authenticated;
commit;
