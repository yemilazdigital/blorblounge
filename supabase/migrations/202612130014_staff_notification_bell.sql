begin;

create table public.staff_notifications (
  id bigint generated always as identity primary key,
  recipient uuid not null references public.staff_profiles(id),
  audience text not null,
  subject_staff uuid references public.staff_profiles(id),
  kind text not null,
  title text not null,
  detail text not null,
  destination text not null,
  reference text,
  urgent boolean not null default false,
  bucket bigint,
  event_count integer not null default 1,
  updated_at timestamptz not null default clock_timestamp(),
  read_at timestamptz,
  unique (recipient,audience,kind,bucket)
);
alter table public.staff_notifications enable row level security;
revoke all on public.staff_notifications from public, anon, authenticated;
create index staff_notifications_recent on public.staff_notifications(recipient,updated_at desc,id desc);
create index staff_notifications_unread on public.staff_notifications(recipient,updated_at desc) where read_at is null;

create function public.staff_notice_allowed(person public.staff_profiles, audience text, subject_staff uuid)
returns boolean language sql stable set search_path = '' as $$
  select person.status='active' and case
    when audience='personal' then person.id=subject_staff
    when audience='personal_admin' then person.id=subject_staff or person.role='admin'
    when person.role='admin' then true
    when person.role='manager' then person.manager_access_enabled and not (
      case audience when 'service_menu' then 'menu' else audience end = any(person.manager_access_revoked)
    )
    when audience='orders' then person.role in ('staff','server','cashier')
    when audience='reservations' then person.role in ('staff','cashier')
    when audience='service_menu' then person.role in ('staff','server','cashier')
    else false
  end
$$;

-- Routine events with the same audience and kind share one notice per five-minute window.
create function public.push_staff_notice(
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
    and (not on_duty or p.role in ('admin','manager') or exists (
      select 1 from public.shifts s where s.staff_id=p.id and s.clock_out is null
    ))
  order by p.id
  on conflict (recipient,audience,kind,bucket) do update
  set title=excluded.title,detail=excluded.detail,destination=excluded.destination,reference=excluded.reference,
    urgent=excluded.urgent,event_count=public.staff_notifications.event_count+1,
    updated_at=clock_timestamp(),read_at=null
$$;

create function public.visible_staff_notifications() returns setof public.staff_notifications
language sql stable set search_path = '' as $$
  select n.* from public.staff_notifications n join public.staff_profiles p on p.id=n.recipient
  where p.id=auth.uid() and n.updated_at>=now()-interval '90 days'
    and public.staff_notice_allowed(p,n.audience,n.subject_staff)
$$;

create function public.staff_notification_inbox(before_time timestamptz default null,before_id bigint default null,
  summary_only boolean default false)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'unread',(select count(*) from public.visible_staff_notifications() where read_at is null),
    'items',case when summary_only then '[]'::jsonb else coalesce((select jsonb_agg(to_jsonb(page) order by page.updated_at desc,page.id desc) from (
      select n.id,n.kind,n.title,n.detail,n.destination,n.reference,n.urgent,n.event_count,n.updated_at,n.read_at
      from public.visible_staff_notifications() n
      where before_time is null or (n.updated_at,n.id)<(before_time,before_id)
      order by n.updated_at desc,n.id desc limit 21
    ) page),'[]'::jsonb) end
  )
$$;

create function public.read_staff_notification(notice_id bigint, seen_events integer)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  update public.staff_notifications n set read_at=coalesce(n.read_at,clock_timestamp())
  where n.id=notice_id and n.event_count=seen_events and n.recipient=auth.uid()
    and exists (select 1 from public.visible_staff_notifications() v where v.id=n.id);
  return found;
end;
$$;

create function public.read_all_staff_notifications() returns void
language sql security definer set search_path = '' as $$
  update public.staff_notifications n set read_at=clock_timestamp()
  where n.recipient=auth.uid() and n.read_at is null
    and exists (select 1 from public.visible_staff_notifications() v where v.id=n.id)
$$;

create function public.notify_staff_payroll() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  label text;
  employee text;
begin
  label := case new.kind
    when 'salary' then 'Salary updated'
    when 'bonus' then 'Bonus recorded'
    when 'payment' then 'Payroll payment recorded'
    when 'repayment' then 'Payroll repayment recorded'
    when 'debt' then case when new.stock_movement_id is null then 'Payroll balance updated' else 'Stock shortfall recorded' end
  end;
  if label is null then return new; end if;
  select p.name into employee from public.staff_profiles p where p.id=new.staff_id;
  perform public.push_staff_notice('personal_admin','payroll',label,
    format('%s · ₦%s · %s',employee,new.amount,new.note),'payroll',new.staff_id::text,new.staff_id);
  return new;
end;
$$;
create trigger notify_staff_payroll after insert on public.payroll_entries
for each row execute function public.notify_staff_payroll();

create function public.notify_staff_menu_item() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  audience text;
begin
  if tg_op='DELETE' then
    perform public.push_staff_notice(case when old.available then 'service_menu' else 'menu' end,'menu-availability',
      'Menu item removed',old.name,'menu',grouped=>true);
    return old;
  end if;
  if tg_op='INSERT' then
    perform public.push_staff_notice(case when new.available then 'service_menu' else 'menu' end,'menu-new',
      'Menu item added',new.name,'menu',grouped=>true);
    return new;
  end if;
  audience := case when new.available or old.available then 'service_menu' else 'menu' end;
  if new.price is distinct from old.price then
    perform public.push_staff_notice(audience,'menu-price','Menu price updated',
      format('%s · ₦%s to ₦%s',new.name,old.price,new.price),'menu',grouped=>true);
  end if;
  if new.available is distinct from old.available or new.ordering_paused is distinct from old.ordering_paused then
    perform public.push_staff_notice(audience,'menu-availability','Menu availability updated',
      new.name || ' · ' || case when not new.available then 'Hidden from the guest menu'
        when new.ordering_paused then 'Table ordering paused' else 'Visible and open for ordering, subject to stock' end,
      'menu',grouped=>true);
  end if;
  return new;
end;
$$;
create trigger notify_staff_menu_item after insert or update of price,available,ordering_paused or delete on public.menu_items
for each row execute function public.notify_staff_menu_item();

create function public.notify_staff_stock_level() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  item record;
  was_available boolean;
  is_available boolean;
begin
  if new.archived_at is null and ((new.quantity=0 and old.quantity>0) or
      (new.needs_restock and not old.needs_restock)) then
    perform public.push_staff_notice('stock','stock-alert',case when new.quantity=0 then 'Stock sold out' else 'Low stock' end,
      format('%s · %s %s remaining',new.name,new.quantity,new.unit),'stock',grouped=>true);
  end if;
  for item in
    select m.id,m.name,l.units_per_sale
    from public.menu_stock_links l join public.menu_items m on m.id=l.menu_item_id
    where l.inventory_id=new.id and m.available and not exists (
      select 1 from public.menu_stock_links other join public.inventory i on i.id=other.inventory_id
      where other.menu_item_id=m.id and other.inventory_id<>new.id
        and (i.archived_at is not null or i.quantity<other.units_per_sale)
    )
  loop
    was_available := old.archived_at is null and old.quantity>=item.units_per_sale;
    is_available := new.archived_at is null and new.quantity>=item.units_per_sale;
    if was_available is distinct from is_available then
      perform public.push_staff_notice('service_menu','menu-stock',
        case when is_available then 'Menu item back in stock' else 'Menu item out of stock' end,
        item.name,'menu',grouped=>true);
    end if;
  end loop;
  return new;
end;
$$;
create trigger notify_staff_stock_level after update of quantity,reorder_level,archived_at on public.inventory
for each row when (old.quantity is distinct from new.quantity or old.reorder_level is distinct from new.reorder_level
  or old.archived_at is distinct from new.archived_at) execute function public.notify_staff_stock_level();

create function public.notify_staff_table_service() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  table_label text;
begin
  select label into table_label from public.dining_tables where id=new.table_id;
  if tg_table_name='table_orders' then
    perform public.push_staff_notice('orders','table-order','New table order',
      format('%s · Order #%s',table_label,new.id),'orders',new.id::text,is_urgent=>true,on_duty=>true);
  else
    perform public.push_staff_notice('orders','table-bill','Bill requested',
      coalesce(table_label,'Dining table'),'bills',new.id::text,is_urgent=>true,on_duty=>true);
  end if;
  return new;
end;
$$;
create trigger notify_staff_table_order after insert on public.table_orders
for each row execute function public.notify_staff_table_service();
create trigger notify_staff_table_bill after insert on public.table_bill_requests
for each row execute function public.notify_staff_table_service();

create function public.notify_staff_access_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  detail text;
begin
  detail := concat_ws(E'\n',
    case when old.role is distinct from new.role then 'Role changed to ' || replace(new.role,'_',' ') || '.' end,
    case when old.status is distinct from new.status then 'Account status changed to ' || new.status || '.' end,
    case when new.role='manager' and old.manager_access_enabled is distinct from new.manager_access_enabled then
      case when new.manager_access_enabled then 'Manager access granted.' else 'Manager access revoked.' end end,
    (select 'Permissions granted: ' || string_agg(replace(key,'_',' '),', ' order by key)
      from unnest(old.manager_access_revoked) key where new.role='manager' and key<>all(new.manager_access_revoked)),
    (select 'Permissions revoked: ' || string_agg(replace(key,'_',' '),', ' order by key)
      from unnest(new.manager_access_revoked) key where new.role='manager' and key<>all(old.manager_access_revoked)));
  if detail<>'' then
    perform public.push_staff_notice('personal_admin','access','Staff access updated',new.name || E'\n' || detail,
      'access',new.id::text,new.id);
  end if;
  return new;
end;
$$;
create trigger notify_staff_access_change after update of role,status,manager_access_enabled,manager_access_revoked on public.staff_profiles
for each row execute function public.notify_staff_access_change();

create function public.notify_staff_activity() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  label text;
  detail text;
  variance numeric;
begin
  case tg_table_name
    when 'reservations' then
      if tg_op='UPDATE' and old.status is not distinct from new.status then return new; end if;
      label := case when tg_op='INSERT' then 'New reservation request' else 'Reservation ' || new.status end;
      perform public.push_staff_notice('reservations','reservation',label,
        format('%s · %s · %s guests',new.visit_date,to_char(new.visit_time,'HH24:MI'),new.party_size),'reservations',new.id::text);
    when 'staff_message_recipients' then
      select m.subject,p.name into detail,label from public.staff_messages m
      join public.staff_profiles p on p.id=m.sender_id where m.id=new.message_id;
      perform public.push_staff_notice('personal','message','New staff message',
        format('%s · %s',label,detail),'messages',new.message_id::text,new.staff_id);
    when 'shifts' then
      if tg_op='UPDATE' and (new.clock_out is null or old.clock_out is not distinct from new.clock_out) then return new; end if;
      perform public.push_staff_notice('personal','shift',
        case when new.clock_out is null then 'Checked in' else 'Checked out' end,
        to_char(coalesce(new.clock_out,new.clock_in) at time zone 'Africa/Lagos','DD Mon YYYY · HH24:MI') || ' Ibadan time',
        'attendance',new.id::text,new.staff_id);
    when 'inventory_purchases' then
      perform public.push_staff_notice('stock','stock-received','Stock received',
        format('%s · %s %s received',new.item_name,new.quantity,new.stock_unit),'stock',grouped=>true);
    when 'stock_movements' then
      select i.name into label from public.inventory i where i.id=new.item_id;
      perform public.push_staff_notice('stock_losses','stock-loss','Stock loss recorded',
        format('%s · %s removed',label,-new.delta),'stock-losses',new.id::text,grouped=>true);
    when 'inventory_counts' then
      if tg_op='UPDATE' and old.status is not distinct from new.status then return new; end if;
      perform public.push_staff_notice('stock_counts','stock-count',
        case new.status when 'pending' then 'Stock count awaiting review' when 'applied' then 'Stock count applied'
          else 'Stock count discarded' end,new.business_day::text,'stock-counts',new.id::text);
    when 'cash_reconciliations' then
      variance := new.counted-(new.opening_float+new.cash_sales+new.cash_added-new.cash_removed);
      if variance<>0 then
        perform public.push_staff_notice('cash_reconciliation','cash-variance','Cash discrepancy recorded',
          format('%s · ₦%s %s',new.business_day,abs(variance),case when variance<0 then 'short' else 'over' end),
          'cash',new.business_day::text,is_urgent=>true);
      end if;
    when 'inventory_invoice_reversals' then
      select format('%s · %s',i.supplier,i.reference) into detail from public.inventory_invoices i where i.id=new.invoice_id;
      perform public.push_staff_notice('purchase_corrections','invoice-correction','Supplier invoice reversed',
        detail,'corrections',new.invoice_id::text);
    when 'business_day_close_events' then
      perform public.push_staff_notice('day_close','business-close',
        case when new.event='closed' then 'Business day closed' else 'Business day reopened' end,
        new.business_day::text,'day-close',new.business_day::text);
  end case;
  return new;
end;
$$;
create trigger notify_staff_reservation after insert or update of status on public.reservations
for each row execute function public.notify_staff_activity();
create trigger notify_staff_message after insert on public.staff_message_recipients
for each row execute function public.notify_staff_activity();
create trigger notify_staff_shift after insert or update of clock_out on public.shifts
for each row execute function public.notify_staff_activity();
create trigger notify_staff_stock_received after insert on public.inventory_purchases
for each row execute function public.notify_staff_activity();
create trigger notify_staff_stock_loss after insert on public.stock_movements
for each row when (new.loss_key is not null) execute function public.notify_staff_activity();
create trigger notify_staff_stock_count after insert or update of status on public.inventory_counts
for each row execute function public.notify_staff_activity();
create trigger notify_staff_cash_reconciliation after insert on public.cash_reconciliations
for each row execute function public.notify_staff_activity();
create trigger notify_staff_invoice_correction after insert on public.inventory_invoice_reversals
for each row execute function public.notify_staff_activity();
create trigger notify_staff_business_close after insert on public.business_day_close_events
for each row execute function public.notify_staff_activity();

revoke all on function public.staff_notice_allowed(public.staff_profiles,text,uuid),
  public.push_staff_notice(text,text,text,text,text,text,uuid,boolean,boolean,boolean), public.visible_staff_notifications(),
  public.staff_notification_inbox(timestamptz,bigint,boolean), public.read_staff_notification(bigint,integer),
  public.read_all_staff_notifications(), public.notify_staff_payroll(), public.notify_staff_menu_item(),
  public.notify_staff_stock_level(), public.notify_staff_table_service(), public.notify_staff_access_change(),
  public.notify_staff_activity() from public, anon, authenticated;
grant execute on function public.staff_notification_inbox(timestamptz,bigint,boolean),
  public.read_staff_notification(bigint,integer), public.read_all_staff_notifications() to authenticated;

commit;
