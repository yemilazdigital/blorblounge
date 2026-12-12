begin;

create function public.read_guest_table_order(table_token uuid, order_key uuid)
returns text language sql stable security definer set search_path = '' as $$
  select orders.status
  from public.table_orders orders
  join public.dining_tables tables on tables.id = orders.table_id
  where orders.request_id = order_key and tables.scan_token = table_token
$$;

create function public.request_table_with_reference(
  guest text, contact text, day date, slot time, guests integer, message text
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  booking_id bigint;
begin
  if day + slot <= (now() at time zone 'Africa/Lagos')
     or day > (now() at time zone 'Africa/Lagos')::date + 365 then
    raise exception 'Choose a future date and time within the next year.';
  end if;
  insert into public.reservations(guest_name,phone,visit_date,visit_time,party_size,notes)
  values (trim(guest),trim(contact),day,slot,guests,coalesce(trim(message),''))
  returning id into booking_id;
  return booking_id;
end;
$$;

create or replace function public.request_table(
  guest text, contact text, day date, slot time, guests integer, message text
) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.request_table_with_reference(guest,contact,day,slot,guests,message);
end;
$$;

revoke all on function public.read_guest_table_order(uuid,uuid),
  public.request_table_with_reference(text,text,date,time,integer,text) from public, anon, authenticated;
grant execute on function public.read_guest_table_order(uuid,uuid),
  public.request_table_with_reference(text,text,date,time,integer,text) to anon, authenticated;

commit;
