begin;

-- Manual service attribution is kept apart from the registered waitstaff roster.
alter table public.waitresses add column manually_entered boolean not null default false,
  add constraint waitresses_manual_service_check check (not manually_entered or (staff_id is null and active));

-- Keep manual names distinct from existing staff/roster identities, even if the
-- names match. Repeated entries of the same manual name reuse one reference.
drop index public.waitress_name_unique;
create unique index waitress_name_unique on public.waitresses(lower(trim(name)))
  where staff_id is null and not manually_entered;
create unique index waitress_manual_service_name_unique on public.waitresses(lower(trim(name)))
  where manually_entered;

alter policy waitresses_edit on public.waitresses
  using (staff_id is null and not manually_entered and public.staff_role_for('roster') in ('manager','admin'))
  with check (staff_id is null and not manually_entered and public.staff_role_for('roster') in ('manager','admin'));

create function public.resolve_manual_service_name(served_by text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare
  service_name text := trim(coalesce(served_by,''));
  service_id bigint;
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can enter a manual service name.';
  end if;
  if length(service_name) not between 1 and 100 then
    raise exception 'Enter the name of the person who served the customer (1 to 100 characters).';
  end if;
  insert into public.waitresses(name,staff_id,active,manually_entered)
    values(service_name,null,true,true)
    on conflict (lower(trim(name))) where manually_entered do nothing;
  select w.id into service_id from public.waitresses w
    where w.manually_entered and lower(trim(w.name))=lower(service_name);
  return service_id;
end;
$$;

-- Resolve the name and save the sale in the same transaction, reusing all
-- existing checkout, stock, VAT, payment and idempotency validation.
create function public.record_other_served_sale(
  sale_key uuid, served_by text, payment_method text, business_date date, sale_notes text, items jsonb, checkout jsonb
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.record_itemised_sale(sale_key,public.resolve_manual_service_name(served_by),
    payment_method,business_date,sale_notes,items,checkout);
end;
$$;

create function public.save_other_served_pending_sale(
  draft_key uuid, served_by text, business_date date, sale_notes text, sale_lines jsonb,
  expected_version integer default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can enter a manual service name.';
  end if;
  if exists(select 1 from public.pending_sales d where d.id=draft_key and
      (d.booked_role='server' or d.service_order_id is not null)) then
    raise exception 'Keep the waitstaff attribution on an order booked by waitstaff.';
  end if;
  return public.save_pending_sale(draft_key,null,public.resolve_manual_service_name(served_by),
    business_date,sale_notes,sale_lines,expected_version);
end;
$$;

create or replace function public.read_customer_receipt(receipt_token uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'reference',upper(left(replace(s.id::text,'-',''),12)),
    'business_date',s.sale_date,
    'served_by',w.name,
    'payment',s.payment,
    'terminal_name',s.terminal_name,
    'payment_reference_tail',right(s.payment_reference,4),
    'net_subtotal',coalesce(s.net_subtotal,s.amount),
    'vat_amount',s.vat_amount,
    'vat_rate',s.vat_rate,
    'vat_mode',s.vat_mode,
    'total',s.amount,
    'voided',s.voided,
    'items',coalesce((
      select jsonb_agg(jsonb_build_object('name',l.item_name,'quantity',l.quantity,'price',l.unit_price)
        order by l.item_name,l.menu_item_id)
      from public.sale_items l where l.sale_id=s.id
    ),'[]'::jsonb)
  )
  from public.sale_receipt_issues i join public.sales s on s.id=i.sale_id
  join public.waitresses w on w.id=s.waitress_id
  where i.public_token=receipt_token
$$;

revoke all on function public.resolve_manual_service_name(text),
  public.record_other_served_sale(uuid,text,text,date,text,jsonb,jsonb),
  public.save_other_served_pending_sale(uuid,text,date,text,jsonb,integer)
  from public,anon,authenticated;
grant execute on function public.record_other_served_sale(uuid,text,text,date,text,jsonb,jsonb),
  public.save_other_served_pending_sale(uuid,text,date,text,jsonb,integer) to authenticated;

commit;
