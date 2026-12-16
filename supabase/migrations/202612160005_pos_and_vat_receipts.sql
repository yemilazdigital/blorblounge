begin;

create table public.pos_terminals (
  id smallint primary key,
  name text not null unique
);
insert into public.pos_terminals values (1,'POS 1'),(2,'POS 2'),(3,'POS 3');
alter table public.pos_terminals enable row level security;

create table public.checkout_vat_settings (
  id boolean primary key default true check (id),
  mode text not null default 'off' check (mode in ('off','inclusive','exclusive')),
  rate numeric(5,2) not null default 0 check (rate between 0 and 100),
  exempt_items bigint[] not null default '{}',
  version integer not null default 1
);
insert into public.checkout_vat_settings default values;
alter table public.checkout_vat_settings enable row level security;

alter table public.sales drop constraint sales_payment_check,
  add constraint sales_payment_check check (payment in ('Cash','Transfer','POS','Other','Card','POS Transfer')),
  add column terminal_id smallint references public.pos_terminals(id),
  add column terminal_name text,
  add column payment_reference text,
  add column net_subtotal numeric(12,2),
  add column vat_amount numeric(12,2),
  add column vat_rate numeric(5,2),
  add column vat_mode text,
  add constraint sales_checkout_snapshot check (
    (terminal_id is null) = (terminal_name is null)
    and (terminal_id is null or payment in ('Card','POS Transfer'))
    and (payment not in ('Card','POS Transfer') or terminal_id is not null)
    and (payment_reference is null or length(payment_reference) <= 80)
    and (net_subtotal is null or (
      net_subtotal >= 0 and vat_amount >= 0 and amount=net_subtotal+vat_amount
      and vat_rate between 0 and 100 and vat_mode in ('off','inclusive','exclusive')
    ))
  );

create function public.get_checkout_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('sales'),'') not in ('cashier','server','admin','manager') then
    raise exception 'Sales access required.';
  end if;
  return (select jsonb_build_object('mode',v.mode,'rate',v.rate,'version',v.version,'exempt_items',v.exempt_items,
    'terminals',(select jsonb_agg(to_jsonb(t) order by t.id) from public.pos_terminals t))
    from public.checkout_vat_settings v where v.id);
end;
$$;

create function public.set_checkout_vat(vat_mode text, vat_rate numeric, exempt_menu_items bigint[]) returns void
language plpgsql security definer set search_path = '' as $$
declare before_settings public.checkout_vat_settings%rowtype;
  after_settings public.checkout_vat_settings%rowtype;
begin
  if public.staff_role() is distinct from 'admin' or not exists(
    select 1 from public.staff_profiles where id=auth.uid() and role='admin' and status='active'
  ) then raise exception 'Administrator access required to change VAT.'; end if;
  if vat_mode is null or vat_mode not in ('off','inclusive','exclusive')
    or vat_rate is null or vat_rate<0 or vat_rate>100 or vat_rate<>round(vat_rate,2)
    or (vat_mode<>'off' and vat_rate=0)
    or exists(select 1 from unnest(exempt_menu_items) e(id) where not exists(select 1 from public.menu_items m where m.id=e.id))
  then raise exception 'Check the VAT rate, price treatment and exempt menu items.'; end if;
  select * into before_settings from public.checkout_vat_settings where id for update;
  update public.checkout_vat_settings set mode=vat_mode,rate=case when vat_mode='off' then 0 else vat_rate end,
    exempt_items=array(select distinct e from unnest(exempt_menu_items) e order by e),version=version+1
  where id returning * into after_settings;
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
  values(auth.uid(),'UPDATE','checkout_vat_settings','true',to_jsonb(before_settings),to_jsonb(after_settings));
end;
$$;

create function public.sale_checkout_values(method text, checkout jsonb, lines jsonb, line_total numeric)
returns jsonb language plpgsql volatile set search_path = '' as $$
declare
  settings public.checkout_vat_settings%rowtype;
  terminal public.pos_terminals%rowtype;
  terminal_key smallint := nullif(checkout->>'terminal_id','')::smallint;
  reference text := nullif(trim(checkout->>'reference'),'');
  taxable numeric;
  tax numeric := 0;
  net numeric;
  total numeric;
begin
  if method is null or method not in ('Cash','Transfer','POS','Other','Card','POS Transfer') then
    raise exception 'Choose a payment method.';
  end if;
  if method in ('Card','POS Transfer') then
    select * into terminal from public.pos_terminals where id=terminal_key;
    if not found then raise exception 'Select the POS machine used for this payment.'; end if;
  elsif terminal_key is not null or method='POS' then
    raise exception 'Choose Card or Transfer to POS before selecting a machine.';
  end if;
  if length(reference)>80 then raise exception 'Use a payment reference of up to 80 characters.'; end if;

  select * into strict settings from public.checkout_vat_settings where id for share;
  if checkout is not null and (checkout->>'vat_version')::integer is distinct from settings.version then
    raise exception 'VAT settings changed. Refresh Sales and confirm the amount before taking payment.';
  end if;
  if checkout is null and settings.mode<>'off' then
    raise exception 'Refresh Sales to confirm the VAT-inclusive amount before taking payment.';
  end if;
  if settings.mode<>'off' then
    select coalesce(sum(i.quantity*i.unit_price),0) into taxable
    from jsonb_to_recordset(lines) i(id bigint,quantity integer,unit_price numeric)
    where i.id<>all(settings.exempt_items);
    if settings.mode='inclusive' then tax := round(taxable*settings.rate/(100+settings.rate),2);
    else tax := round(taxable*settings.rate/100,2); end if;
  end if;
  net := line_total-case when settings.mode='inclusive' then tax else 0 end;
  total := net+tax;
  if total<=0 or total>9999999999.99 then raise exception 'Enter a sale total within the supported range.'; end if;
  if checkout is not null and (checkout->>'expected_total')::numeric is distinct from total then
    raise exception 'The amount due changed. Review the total before taking payment.';
  end if;
  return jsonb_build_object('terminal_id',terminal.id,'terminal_name',terminal.name,'reference',reference,
    'net',net,'tax',tax,'rate',settings.rate,'mode',settings.mode,'total',total);
end;
$$;

create function public.sale_payment_retry_matches(sale public.sales,method text,checkout jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select (sale).payment=method
    and (sale).terminal_id is not distinct from nullif(checkout->>'terminal_id','')::smallint
    and (sale).payment_reference is not distinct from nullif(trim(checkout->>'reference'),'')
    and (checkout is null or (sale).amount=(checkout->>'expected_total')::numeric)
$$;

create function public.post_cashier_sale(
  sale_key uuid, server_id bigint, payment_method text, business_date date, sale_notes text, items jsonb, checkout jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  previous public.sales%rowtype;
  item_count integer;
  total numeric;
  matched integer;
  checkout_values jsonb;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and public.staff_role_for('sales') = 'cashier' for share;
  if not found then raise exception 'Only a cashier can finalize a sale.'; end if;
  if sale_key is null or server_id is null or business_date is null or not isfinite(business_date)
      or business_date > (now() at time zone 'Africa/Lagos')::date
      or payment_method is null or payment_method not in ('Cash','Transfer','POS','Other','Card','POS Transfer')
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
    if previous.recorded_by = auth.uid() and previous.waitress_id = server_id and public.sale_payment_retry_matches(previous,payment_method,checkout)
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

  checkout_values := public.sale_checkout_values(payment_method,checkout,items,total);
  insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes,
    terminal_id,terminal_name,payment_reference,net_subtotal,vat_amount,vat_rate,vat_mode)
  values(sale_key,server_id,auth.uid(),(checkout_values->>'total')::numeric,payment_method,business_date,coalesce(sale_notes,''),
    (checkout_values->>'terminal_id')::smallint,checkout_values->>'terminal_name',checkout_values->>'reference',
    (checkout_values->>'net')::numeric,(checkout_values->>'tax')::numeric,
    (checkout_values->>'rate')::numeric,checkout_values->>'mode');
  insert into public.sale_items(sale_id,menu_item_id,item_name,unit_price,quantity)
  select sale_key,m.id,m.name || case when m.selling_unit <> 'each' then ' (per ' || m.selling_unit || ')' else '' end,m.price,i.quantity
    from public.menu_items m join jsonb_to_recordset(items) as i(id bigint,quantity integer) on i.id = m.id;
end;
$$;

create or replace function public.post_cashier_sale(
  sale_key uuid, server_id bigint, payment_method text, business_date date, sale_notes text, items jsonb
) returns void language sql security definer set search_path = '' as $$
  select public.post_cashier_sale(sale_key,server_id,payment_method,business_date,sale_notes,items,null)
$$;

create function public.record_itemised_sale(
  sale_key uuid,server_id bigint,payment_method text,business_date date,sale_notes text,items jsonb,checkout jsonb
) returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can finalize a sale.';
  end if;
  if exists (select 1 from public.pending_sales d where d.id=sale_key) then
    raise exception 'Finalize this sale from the pending queue.';
  end if;
  perform public.post_cashier_sale(sale_key,server_id,payment_method,business_date,sale_notes,items,checkout);
end;
$$;

create function public.finalize_pending_sale(draft_key uuid, payment_method text, expected_version integer, checkout jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  draft public.pending_sales%rowtype;
  sale_key uuid;
  checkout_values jsonb;
begin
  perform 1 from public.staff_profiles where id=auth.uid() and status='active' for share;
  if public.staff_role_for('sales') is distinct from 'cashier' then
    raise exception 'Only a cashier can finalize a sale.';
  end if;
  select * into draft from public.pending_sales d
  where d.id=draft_key and d.cashier_id=auth.uid() for update;
  if not found then raise exception 'This sale belongs to another cashier or is unavailable.'; end if;
  if draft.status='finalized' and exists (
    select 1 from public.sales s where s.id=draft.sale_id and public.sale_payment_retry_matches(s,payment_method,checkout)
  ) then return draft.sale_id; end if;
  if draft.status <> 'pending' or draft.version is distinct from expected_version then
    raise exception 'This pending sale changed. Refresh before finalizing.';
  end if;
  perform 1 from public.shifts where staff_id=auth.uid() and clock_out is null for share;
  if not found then raise exception 'Check in before finalizing pending sales.'; end if;
  sale_key := gen_random_uuid();
  if draft.service_order_id is null then
    perform public.post_cashier_sale(sale_key,draft.waitress_id,payment_method,draft.sale_date,draft.notes,draft.items,checkout);
  else
    checkout_values := public.sale_checkout_values(payment_method,checkout,draft.items,draft.amount);
    perform m.id from public.menu_items m
      join jsonb_to_recordset(draft.items) i(id bigint) on i.id=m.id order by m.id for share of m;
    insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes,
      terminal_id,terminal_name,payment_reference,net_subtotal,vat_amount,vat_rate,vat_mode)
    values(sale_key,draft.waitress_id,auth.uid(),(checkout_values->>'total')::numeric,payment_method,draft.sale_date,draft.notes,
      (checkout_values->>'terminal_id')::smallint,checkout_values->>'terminal_name',checkout_values->>'reference',
    (checkout_values->>'net')::numeric,(checkout_values->>'tax')::numeric,
    (checkout_values->>'rate')::numeric,checkout_values->>'mode');
    insert into public.sale_items(sale_id,menu_item_id,item_name,unit_price,quantity,
      category_snapshot_id,category_snapshot_name,menu_group_snapshot)
    select sale_key,i.id,i.name || case when i.selling_unit is not null and i.selling_unit<>'each'
        then ' (per ' || i.selling_unit || ')' else '' end,i.unit_price,i.quantity,i.category_id,i.category_name,i.menu_group
    from jsonb_to_recordset(draft.items) i(id bigint,name text,unit_price numeric,quantity integer,
      category_id bigint,category_name text,menu_group text,selling_unit text);
  end if;
  update public.pending_sales
  set status='finalized',sale_id=sale_key,updated_at=now(),version=version+1
  where id=draft_key;
  return sale_key;
end;
$$;

create or replace function public.finalize_pending_sale(draft_key uuid, payment_method text, expected_version integer)
returns uuid language sql security definer set search_path = '' as $$
  select public.finalize_pending_sale(draft_key,payment_method,expected_version,null)
$$;

create or replace function public.read_customer_receipt(receipt_token uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'reference',upper(left(replace(s.id::text,'-',''),12)),
    'business_date',s.sale_date,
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
      select jsonb_agg(jsonb_build_object(
        'name',l.item_name,'quantity',l.quantity,'price',l.unit_price
      ) order by l.item_name,l.menu_item_id)
      from public.sale_items l where l.sale_id = s.id
    ),'[]'::jsonb)
  )
  from public.sale_receipt_issues i join public.sales s on s.id = i.sale_id
  where i.public_token = receipt_token
$$;

create function public.pos_closing_totals(day_to_check date) returns jsonb
language sql stable set search_path = '' as $$
  with paid as (
    select s.terminal_id,s.payment,s.amount,s.vat_amount from public.sales s
    where s.sale_date=day_to_check and not s.voided
  ), totals as (
    select t.id,t.name,
      coalesce(sum(p.amount) filter (where p.payment='Card'),0) as card,
      coalesce(sum(p.amount) filter (where p.payment='POS Transfer'),0) as transfer,
      count(p.terminal_id) as transactions,coalesce(sum(p.amount),0) as total
    from public.pos_terminals t left join paid p on p.terminal_id=t.id group by t.id,t.name
  )
  select jsonb_build_object(
    'terminals',(select jsonb_agg(to_jsonb(t) order by t.id) from totals t),
    'unassigned',(select coalesce(sum(p.amount),0) from paid p where p.payment='POS' and p.terminal_id is null),
    'vat',(select coalesce(sum(p.vat_amount),0) from paid p)
  )
$$;

create or replace function public.business_day_status_snapshot(day_to_check date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'sales_total',(select coalesce(sum(s.amount),0) from public.sales s where s.sale_date=day_to_check and not s.voided),
    'pos',public.pos_closing_totals(day_to_check),
    'payments',coalesce((select jsonb_object_agg(t.payment,t.amount) from (
      select s.payment,sum(s.amount) amount from public.sales s where s.sale_date=day_to_check and not s.voided group by s.payment
    ) t),'{}'::jsonb),
    'cash',(select jsonb_build_object('recorded_at',c.recorded_at,'cash_sales',c.cash_sales,
      'counted',c.counted,'expected',c.opening_float+c.cash_sales+c.cash_added-c.cash_removed,
      'variance',c.counted-(c.opening_float+c.cash_sales+c.cash_added-c.cash_removed))
      from public.cash_reconciliations c where c.business_day=day_to_check order by c.recorded_at desc,c.id desc limit 1),
    'pending_counts',(select count(*) from public.inventory_counts c where c.business_day=day_to_check and c.status='pending'),
    'stock_losses',(select count(*) from public.stock_movements m where m.loss_key is not null
      and m.created_at >= (day_to_check::timestamp at time zone 'Africa/Lagos')
      and m.created_at < ((day_to_check+1)::timestamp at time zone 'Africa/Lagos')),
    'open_orders',(select count(*) from public.table_orders where status in ('pending','accepted')),
    'unresolved_bills',(select count(*) from public.table_bill_requests where handled_at is null)
  )
$$;

create or replace function public.business_day_close_report(day_to_check date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  last_event public.business_day_close_events%rowtype;
  day_summary jsonb;
begin
  perform public.require_inventory_control('day_close');
  if day_to_check is null or not isfinite(day_to_check) then raise exception 'Choose an Ibadan business date.'; end if;
  select * into last_event from public.business_day_close_events where business_day=day_to_check order by id desc limit 1;
  day_summary := case when last_event.event='closed' then last_event.summary else public.business_day_status_snapshot(day_to_check) end;
  if not (day_summary ? 'pos') then
    day_summary := day_summary || jsonb_build_object('pos',public.pos_closing_totals(day_to_check));
  end if;
  return jsonb_build_object('status',case when last_event.event='closed' then 'closed' else 'open' end,
    'summary',day_summary,
    'events',(select coalesce(jsonb_agg(to_jsonb(history) order by history.id desc),'[]'::jsonb) from (
      select e.id,e.event,e.note,e.recorded_at,p.name as actor from public.business_day_close_events e
      join public.staff_profiles p on p.id=e.actor where e.business_day=day_to_check order by e.id desc limit 20
    ) history));
end;
$$;

create or replace function public.shift_close_summary(business_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare summary jsonb := public.shift_close_summary_base(business_day)
  || jsonb_build_object('pos',public.pos_closing_totals(business_day));
begin
  if coalesce(public.staff_role_for('stock_losses'),'') not in ('admin','manager') then
    return summary - 'losses' - 'recent_losses';
  end if;
  return summary;
end;
$$;

create or replace function public.daily_profit_report(start_day date, end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('daily_profit',start_day,end_day);
  return (with daily as (
    select s.sale_date as day,sum(coalesce(s.net_subtotal,s.amount)) as revenue,
      count(*) filter (where c.cost is null) as missing_cost_sales,
      case when count(c.cost) = count(*) then round(sum(c.cost),2) end as cost
    from public.sales s
    left join lateral (
      select case when count(c.unit_cost) = count(*) then sum(-m.delta * c.unit_cost) end as cost
      from public.inventory_cost_snapshots c
      join public.stock_movements m on m.id = c.movement_id
      where c.sale_id = s.id
    ) c on true
    where not s.voided and s.sale_date between start_day and end_day
    group by s.sale_date
  )
  select coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object(
    'profit',d.revenue - d.cost,'margin',round(100 * (d.revenue - d.cost) / nullif(d.revenue,0),2))
    order by d.day desc),'[]'::jsonb) from daily d);
end;
$$;

revoke all on function public.sale_checkout_values(text,jsonb,jsonb,numeric),
  public.sale_payment_retry_matches(public.sales,text,jsonb),
  public.post_cashier_sale(uuid,bigint,text,date,text,jsonb,jsonb),
  public.pos_closing_totals(date),
  public.get_checkout_settings(),public.set_checkout_vat(text,numeric,bigint[]),
  public.record_itemised_sale(uuid,bigint,text,date,text,jsonb,jsonb),
  public.finalize_pending_sale(uuid,text,integer,jsonb) from public,anon,authenticated;
grant execute on function public.get_checkout_settings(),public.set_checkout_vat(text,numeric,bigint[]),
  public.record_itemised_sale(uuid,bigint,text,date,text,jsonb,jsonb),
  public.finalize_pending_sale(uuid,text,integer,jsonb) to authenticated;

commit;
