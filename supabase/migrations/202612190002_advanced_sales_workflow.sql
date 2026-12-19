begin;

alter table public.sales
  drop constraint sales_payment_check,
  add constraint sales_payment_check check (payment in ('Cash','Transfer','POS','Other','Card','POS Transfer','Split')),
  add column split_payments jsonb not null default '[]'::jsonb,
  add column discount_amount numeric(12,2) not null default 0 check(discount_amount>=0),
  add column discount_percent numeric(5,2) not null default 0 check(discount_percent>=0 and discount_percent<100),
  add column refund_at timestamptz,
  add column refund_reason text,
  add column refund_by uuid references public.staff_profiles(id),
  add constraint sales_split_payment_shape check (
    jsonb_typeof(split_payments)='array' and
    ((payment='Split' and jsonb_array_length(split_payments) between 2 and 8)
      or (payment<>'Split' and split_payments='[]'::jsonb)));

alter table public.pending_sales add column overdue_alert_at timestamptz,
  add column kitchen_financial_revision integer not null default 0,
  add column merged_into uuid references public.pending_sales(id);

create table public.booking_discounts (
  id bigint generated always as identity primary key,
  booking_id uuid not null references public.pending_sales(id),
  booking_version integer not null,
  percent numeric(5,2) not null check(percent>0 and percent<100),
  reason text not null check(length(reason) between 1 and 300),
  requested_by uuid not null references public.staff_profiles(id),
  requested_at timestamptz not null default now(),
  status text not null default 'pending' check(status in ('pending','approved','rejected')),
  decided_by uuid references public.staff_profiles(id),
  decided_at timestamptz,
  sale_id uuid references public.sales(id),
  unique(booking_id,booking_version)
);
alter table public.booking_discounts enable row level security;
revoke all on public.booking_discounts from public,anon,authenticated;

create table public.pos_reconciliations (
 id bigint generated always as identity primary key,
 business_day date not null,
 expected jsonb not null,
 actual jsonb not null,
 note text not null,
 recorded_by uuid not null references public.staff_profiles(id),
 recorded_at timestamptz not null default now()
);
alter table public.pos_reconciliations enable row level security;
revoke all on public.pos_reconciliations from public,anon,authenticated;
create trigger guard_pos_reconciliation_day before insert on public.pos_reconciliations
for each row execute function public.guard_business_day_entry();

create function public.day_payment_lines(day_to_check date)
returns table(payment text,terminal_id smallint,amount numeric)
language sql stable set search_path='' as $$
  select s.payment,s.terminal_id,s.amount from public.sales s where s.sale_date=day_to_check and not s.voided and s.payment<>'Split'
  union all
  select p.method,p.terminal_id,p.amount from public.sales s
  cross join lateral jsonb_to_recordset(s.split_payments) p(method text,terminal_id smallint,amount numeric)
  where s.sale_date=day_to_check and not s.voided and s.payment='Split'
$$;

create or replace function public.cash_sales_for_reconciliation(business_day date) returns numeric
language sql stable set search_path='' as $$
  select coalesce(sum(p.amount),0) from public.day_payment_lines(business_day) p where p.payment='Cash'
$$;


create or replace function public.sale_checkout_values(method text, checkout jsonb, lines jsonb, line_total numeric, discount_percent numeric)
returns jsonb language plpgsql volatile set search_path = '' as $$
declare
  settings public.checkout_vat_settings%rowtype;
  terminal public.pos_terminals%rowtype;
  terminal_key smallint := nullif(checkout->>'terminal_id','')::smallint;
  discount_amount numeric := 0;
  tenders jsonb := '[]'::jsonb;
  reference text := nullif(trim(checkout->>'reference'),'');
  taxable numeric;
  tax numeric := 0;
  net numeric;
  total numeric;
begin
  if method is null or method not in ('Cash','Transfer','POS','Other','Card','POS Transfer','Split') then
    raise exception 'Choose a payment method.';
  end if;
  if method='Split' then
    if terminal_key is not null or reference is not null then raise exception 'Enter payment details on each split payment.'; end if;
  elsif method in ('Card','POS Transfer') then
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
  if discount_percent is null or discount_percent<0 or discount_percent>=100 then raise exception 'Invalid discount.'; end if;
  discount_amount := round(line_total*discount_percent/100,2);
  line_total := line_total-discount_amount;
  if settings.mode<>'off' then
    select coalesce(sum(i.quantity*i.unit_price),0) into taxable
    from jsonb_to_recordset(lines) i(id bigint,quantity integer,unit_price numeric)
    where i.id<>all(settings.exempt_items);
    taxable := taxable-round(taxable*discount_percent/100,2);
    if settings.mode='inclusive' then tax := round(taxable*settings.rate/(100+settings.rate),2);
    else tax := round(taxable*settings.rate/100,2); end if;
  end if;
  net := line_total-case when settings.mode='inclusive' then tax else 0 end;
  total := net+tax;
  if total<=0 or total>9999999999.99 then raise exception 'Enter a sale total within the supported range.'; end if;
  if checkout is not null and (checkout->>'expected_total')::numeric is distinct from total then
    raise exception 'The amount due changed. Review the total before taking payment.';
  end if;
  if method='Split' then
    if jsonb_typeof(checkout->'payments') is distinct from 'array' or jsonb_array_length(checkout->'payments') not between 2 and 8 then
      raise exception 'Enter two to eight separate payments.';
    end if;
    if exists(select 1 from jsonb_to_recordset(checkout->'payments') p(method text,amount numeric,terminal_id smallint,reference text,guest text)
      where p.method is null or p.method not in ('Cash','Transfer','Other','Card','POS Transfer')
        or p.amount is null or p.amount<=0 or p.amount<>round(p.amount,2)
        or length(coalesce(p.reference,''))>80 or length(coalesce(p.guest,''))>60
        or (p.method in ('Card','POS Transfer') and not exists(select 1 from public.pos_terminals t where t.id=p.terminal_id))
        or (p.method not in ('Card','POS Transfer') and p.terminal_id is not null))
      or (select sum(p.amount) from jsonb_to_recordset(checkout->'payments') p(amount numeric)) is distinct from total
    then raise exception 'Check each payment method, POS machine and amount. The payments must equal the amount due.'; end if;
    select jsonb_agg(jsonb_build_object('method',p.method,'amount',p.amount,'terminal_id',p.terminal_id,
      'terminal_name',t.name,'reference',nullif(trim(p.reference),''),'guest',nullif(trim(p.guest),''))
      order by e.ordinality) into tenders
    from jsonb_array_elements(checkout->'payments') with ordinality e(value,ordinality)
    cross join lateral jsonb_to_record(e.value) p(method text,amount numeric,terminal_id smallint,reference text,guest text)
    left join public.pos_terminals t on t.id=p.terminal_id;
  end if;
  return jsonb_build_object('discount_amount',discount_amount,'discount_percent',discount_percent,'payments',tenders,'terminal_id',terminal.id,'terminal_name',terminal.name,'reference',reference,
    'net',net,'tax',tax,'rate',settings.rate,'mode',settings.mode,'total',total);
end;
$$;

create or replace function public.sale_payment_retry_matches(sale public.sales,method text,checkout jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select (sale).payment=method
    and (sale).terminal_id is not distinct from nullif(checkout->>'terminal_id','')::smallint
    and (sale).payment_reference is not distinct from nullif(trim(checkout->>'reference'),'')
    and (method<>'Split' or (
      select jsonb_agg(jsonb_build_object('method',p.method,'amount',p.amount,'terminal_id',p.terminal_id,'reference',nullif(trim(p.reference),''),'guest',nullif(trim(p.guest),'')) order by e.ordinality)
      from jsonb_array_elements(checkout->'payments') with ordinality e(value,ordinality)
      cross join lateral jsonb_to_record(e.value) p(method text,amount numeric,terminal_id smallint,reference text,guest text)
    ) = (select jsonb_agg(e.value-'terminal_name' order by e.ordinality)
      from jsonb_array_elements((sale).split_payments) with ordinality e))
    and (checkout is null or (sale).amount=(checkout->>'expected_total')::numeric)
$$;

create or replace function public.post_cashier_sale(
  sale_key uuid, server_id bigint, payment_method text, business_date date, sale_notes text, items jsonb, checkout jsonb, discount_percent numeric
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
      or payment_method is null or payment_method not in ('Cash','Transfer','POS','Other','Card','POS Transfer','Split')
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

  checkout_values := public.sale_checkout_values(payment_method,checkout,items,total,discount_percent);
  insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes,
    terminal_id,terminal_name,payment_reference,net_subtotal,vat_amount,vat_rate,vat_mode,split_payments,discount_amount,discount_percent)
  values(sale_key,server_id,auth.uid(),(checkout_values->>'total')::numeric,payment_method,business_date,coalesce(sale_notes,''),
    (checkout_values->>'terminal_id')::smallint,checkout_values->>'terminal_name',checkout_values->>'reference',
    (checkout_values->>'net')::numeric,(checkout_values->>'tax')::numeric,
    (checkout_values->>'rate')::numeric,checkout_values->>'mode',checkout_values->'payments',(checkout_values->>'discount_amount')::numeric,discount_percent);
  insert into public.sale_items(sale_id,menu_item_id,item_name,unit_price,quantity)
  select sale_key,m.id,m.name || case when m.selling_unit <> 'each' then ' (per ' || m.selling_unit || ')' else '' end,m.price,i.quantity
    from public.menu_items m join jsonb_to_recordset(items) as i(id bigint,quantity integer) on i.id = m.id;
end;
$$;

create or replace function public.sale_checkout_values(method text, checkout jsonb, lines jsonb, line_total numeric)
returns jsonb language sql volatile set search_path='' as $$
  select public.sale_checkout_values(method,checkout,lines,line_total,0)
$$;

create or replace function public.post_cashier_sale(sale_key uuid,server_id bigint,payment_method text,business_date date,sale_notes text,items jsonb,checkout jsonb)
returns void language sql security definer set search_path='' as $$
  select public.post_cashier_sale(sale_key,server_id,payment_method,business_date,sale_notes,items,checkout,0)
$$;

revoke all on function public.day_payment_lines(date),public.sale_checkout_values(text,jsonb,jsonb,numeric,numeric),public.post_cashier_sale(uuid,bigint,text,date,text,jsonb,jsonb,numeric) from public,anon,authenticated;


create or replace function public.finalize_pending_sale(draft_key uuid, payment_method text, expected_version integer, checkout jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  draft public.pending_sales%rowtype;
  sale_key uuid;
  checkout_values jsonb;
  approved_percent numeric := 0;
  discount_key bigint;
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
  select a.id,a.percent into discount_key,approved_percent from public.booking_discounts a
  where a.booking_id=draft.id and a.booking_version=draft.version and a.status='approved' for update;
  approved_percent := coalesce(approved_percent,0);
  if exists(select 1 from public.booking_discounts a where a.booking_id=draft.id and a.booking_version=draft.version and a.status='pending') then
    raise exception 'Resolve the pending discount request before collecting payment.';
  end if;
  sale_key := gen_random_uuid();
  if draft.service_order_id is null then
    perform public.post_cashier_sale(sale_key,draft.waitress_id,payment_method,draft.sale_date,draft.notes,draft.items,checkout,approved_percent);
  else
    checkout_values := public.sale_checkout_values(payment_method,checkout,draft.items,draft.amount,approved_percent);
    perform m.id from public.menu_items m
      join jsonb_to_recordset(draft.items) i(id bigint) on i.id=m.id order by m.id for share of m;
    insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes,
      terminal_id,terminal_name,payment_reference,net_subtotal,vat_amount,vat_rate,vat_mode,split_payments,discount_amount,discount_percent)
    values(sale_key,draft.waitress_id,auth.uid(),(checkout_values->>'total')::numeric,payment_method,draft.sale_date,draft.notes,
      (checkout_values->>'terminal_id')::smallint,checkout_values->>'terminal_name',checkout_values->>'reference',
    (checkout_values->>'net')::numeric,(checkout_values->>'tax')::numeric,
    (checkout_values->>'rate')::numeric,checkout_values->>'mode',checkout_values->'payments',(checkout_values->>'discount_amount')::numeric,approved_percent);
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
  if discount_key is not null then update public.booking_discounts set sale_id=sale_key where id=discount_key; end if;
  return sale_key;
end;
$$;

create or replace function public.read_customer_receipt(receipt_token uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'reference',upper(left(replace(s.id::text,'-',''),12)),
    'business_date',s.sale_date,
    'served_by',w.name,
    'payment',s.payment,
    'split_payments',(select coalesce(jsonb_agg(e-'reference' || jsonb_build_object('reference_tail',right(e->>'reference',4))),'[]'::jsonb) from jsonb_array_elements(s.split_payments) e),
    'discount_amount',s.discount_amount,'refund_at',s.refund_at,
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

create or replace function public.pos_closing_totals(day_to_check date) returns jsonb
language sql stable set search_path = '' as $$
  with paid as (
    select p.terminal_id,p.payment,p.amount from public.day_payment_lines(day_to_check) p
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
    'vat',(select coalesce(sum(s.vat_amount),0) from public.sales s where s.sale_date=day_to_check and not s.voided)
  )
$$;

create or replace function public.business_day_status_snapshot(day_to_check date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'sales_total',(select coalesce(sum(s.amount),0) from public.sales s where s.sale_date=day_to_check and not s.voided),
    'pos',public.pos_closing_totals(day_to_check),
    'payments',coalesce((select jsonb_object_agg(t.payment,t.amount) from (
      select p.payment,sum(p.amount) amount from public.day_payment_lines(day_to_check) p group by p.payment
    ) t),'{}'::jsonb),
    'cash',(select jsonb_build_object('recorded_at',c.recorded_at,'cash_sales',c.cash_sales,
      'counted',c.counted,'expected',c.opening_float+c.cash_sales+c.cash_added-c.cash_removed,
      'variance',c.counted-(c.opening_float+c.cash_sales+c.cash_added-c.cash_removed))
      from public.cash_reconciliations c where c.business_day=day_to_check order by c.recorded_at desc,c.id desc limit 1),
    'pos_reconciliation',(select to_jsonb(r) from public.pos_reconciliations r where r.business_day=day_to_check order by r.recorded_at desc,r.id desc limit 1),
    'pending_sales',(select count(*) from public.pending_sales d where d.sale_date=day_to_check and d.status='pending'),
    'pending_counts',(select count(*) from public.inventory_counts c where c.business_day=day_to_check and c.status='pending'),
    'stock_losses',(select count(*) from public.stock_movements m where m.loss_key is not null
      and m.created_at >= (day_to_check::timestamp at time zone 'Africa/Lagos')
      and m.created_at < ((day_to_check+1)::timestamp at time zone 'Africa/Lagos')),
    'open_orders',(select count(*) from public.table_orders where status in ('pending','accepted')),
    'unresolved_bills',(select count(*) from public.table_bill_requests where handled_at is null)
  )
$$;

create or replace function public.shift_close_summary(business_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare summary jsonb := public.shift_close_summary_base(business_day)
  || jsonb_build_object('pos',public.pos_closing_totals(business_day),'payments',(select coalesce(jsonb_object_agg(t.payment,t.amount),'{}'::jsonb) from (select p.payment,sum(p.amount) amount from public.day_payment_lines(business_day) p group by p.payment) t));
begin
  if coalesce(public.staff_role_for('stock_losses'),'') not in ('admin','manager') then
    return summary - 'losses' - 'recent_losses';
  end if;
  return summary;
end;
$$;
-- Management approval is tied to the exact booking version.
create function public.request_booking_discount(booking_key uuid, expected_version integer, discount_rate numeric, explanation text)
returns void language plpgsql security definer set search_path='' as $$
declare d public.pending_sales%rowtype; manager_id uuid;
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then raise exception 'Cashier access required.'; end if;
  if discount_rate is null or discount_rate<=0 or discount_rate>=100 or discount_rate<>round(discount_rate,2)
    or length(trim(coalesce(explanation,''))) not between 1 and 300 then raise exception 'Enter a valid discount percentage and reason.'; end if;
  select * into d from public.pending_sales where id=booking_key and cashier_id=auth.uid() for update;
  if not found or d.status<>'pending' or d.version<>expected_version then raise exception 'Refresh this booking before requesting a discount.'; end if;
  insert into public.booking_discounts(booking_id,booking_version,percent,reason,requested_by)
    values(d.id,d.version,discount_rate,trim(explanation),auth.uid());
  for manager_id in select p.id from public.staff_profiles p where p.status='active' and
    ((p.role='admin' or p.deputy_administrator) or ('manager'=any(public.staff_workspace_roles(p)) and p.manager_access_enabled and not 'sales'=any(p.manager_access_revoked)))
  loop
    perform public.push_staff_notice('personal','discount-request','Discount approval requested',
      'Review the discount request for booking BL-P-' || lpad(d.booking_number::text,6,'0') || '.','discount-approvals',d.id::text,manager_id);
  end loop;
end;
$$;

create function public.list_booking_discounts() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if coalesce(public.staff_role_for('sales'),'') not in ('admin','manager') then raise exception 'Sales management access required.'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(q) order by q.requested_at desc),'[]'::jsonb) from (
    select a.id,a.percent,a.reason,a.requested_at,d.booking_number,d.amount,p.name cashier_name
    from public.booking_discounts a join public.pending_sales d on d.id=a.booking_id
    join public.staff_profiles p on p.id=a.requested_by
    where a.status='pending' and d.status='pending' and d.version=a.booking_version
  ) q);
end;
$$;

create function public.decide_booking_discount(request_key bigint, approved boolean) returns void
language plpgsql security definer set search_path='' as $$
declare d public.pending_sales%rowtype; r public.booking_discounts%rowtype;
begin
  if coalesce(public.staff_role_for('sales'),'') not in ('admin','manager') then raise exception 'Sales management access required.'; end if;
  if approved is null then raise exception 'Choose approve or reject.'; end if;
  select * into r from public.booking_discounts where id=request_key;
  if not found then raise exception 'Discount request unavailable.'; end if;
  select * into d from public.pending_sales where id=r.booking_id for update;
  select * into r from public.booking_discounts where id=request_key for update;
  if d.status<>'pending' or d.version<>r.booking_version or r.status<>'pending' then raise exception 'This request is no longer current.'; end if;
  if r.requested_by=auth.uid() then raise exception 'Another authorized manager must approve or reject your request.'; end if;
  update public.booking_discounts set status=case when approved then 'approved' else 'rejected' end,decided_by=auth.uid(),decided_at=now() where id=request_key;
  perform public.push_staff_notice('personal','discount-decision','Discount request reviewed',
    case when approved then 'Discount approved.' else 'Discount rejected.' end,'pending-sales',d.id::text,d.cashier_id);
end;
$$;

create or replace function public.list_pending_sales_with_kitchen() returns jsonb
language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(to_jsonb(q) || jsonb_build_object('kitchen_stage',
    case when d.service_order_id is null and d.kitchen_items <> '[]'::jsonb then d.kitchen_stage end,
    'overdue_alert_at',d.overdue_alert_at,'discount_status',a.status,'discount_percent',case when a.status='approved' then a.percent else 0 end)
    order by q.updated_at desc,q.booking_number desc),'[]'::jsonb)
  from public.list_pending_sales() q join public.pending_sales d on d.id=q.id
  left join public.booking_discounts a on a.booking_id=d.id and a.booking_version=d.version
$$;

-- Transfer an entire queue to a cashier who is currently on shift.
create function public.handover_pending_sales_from(source_cashier uuid,recipient uuid) returns integer
language plpgsql security definer set search_path='' as $$
declare target_shift bigint; transferred integer; current_count integer;
begin
  if not coalesce(public.staff_role_for('sales') in ('admin','manager') or (public.staff_role_for('sales')='cashier' and source_cashier=auth.uid()),false) then raise exception 'Sales handover access required.'; end if;
  if source_cashier is null or recipient is null or recipient=source_cashier then raise exception 'Choose another cashier.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  select s.id into target_shift from public.shifts s join public.staff_profiles p on p.id=s.staff_id
    where s.staff_id=recipient and s.clock_out is null and p.status='active' and 'cashier'=any(public.staff_workspace_roles(p))
    order by s.id desc limit 1 for share of s,p;
  if not found then raise exception 'Choose an active cashier on shift.'; end if;
  perform d.id from public.pending_sales d where d.cashier_id in (source_cashier,recipient) and d.status='pending' order by d.id for update;
  select count(*) into current_count from public.pending_sales d where d.cashier_id in (source_cashier,recipient) and d.status='pending';
  if current_count>50 then raise exception 'The incoming cashier would exceed 50 pending bookings.'; end if;
  update public.booking_discounts a set booking_version=d.version+1
  from public.pending_sales d where d.cashier_id=source_cashier and d.status='pending'
    and a.booking_id=d.id and a.booking_version=d.version;
  update public.pending_sales set cashier_id=recipient,shift_id=target_shift,updated_at=now(),version=version+1
    where cashier_id=source_cashier and status='pending';
  get diagnostics transferred=row_count;
  if transferred>0 then
    insert into public.audit_log(actor,action,entity,record_id,after_record)
      values(auth.uid(),'SHIFT HANDOVER','pending_sales',source_cashier::text,jsonb_build_object('recipient',recipient,'bookings',transferred));
    perform public.push_staff_notice('personal','pending-sale','Shift handover received',
      transferred::text || ' unpaid bookings transferred to you.','pending-sales',recipient::text,recipient);
  end if;
  return transferred;
end;
$$;

create function public.handover_pending_sales(recipient uuid) returns integer
language sql security definer set search_path='' as $$
  select public.handover_pending_sales_from(auth.uid(),recipient)
$$;

create function public.handover_cashier_queues() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare role_name text:=public.staff_role_for('sales');
begin
  if coalesce(role_name,'') not in ('cashier','admin','manager') then raise exception 'Sales handover access required.'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(q) order by q.name),'[]'::jsonb) from (
    select p.id,p.name,
      (select count(*) from public.pending_sales d where d.cashier_id=p.id and d.status='pending') pending_count,
      (p.status='active' and 'cashier'=any(public.staff_workspace_roles(p)) and exists(select 1 from public.shifts s where s.staff_id=p.id and s.clock_out is null)) on_shift,
      (role_name in ('admin','manager') or p.id=auth.uid()) may_transfer
    from public.staff_profiles p
    where (p.status='active' and 'cashier'=any(public.staff_workspace_roles(p))) or
      (role_name in ('admin','manager') and exists(select 1 from public.pending_sales d where d.cashier_id=p.id and d.status='pending'))
  ) q);
end;
$$;
revoke all on function public.handover_pending_sales_from(uuid,uuid),public.handover_cashier_queues() from public,anon,authenticated;
grant execute on function public.handover_pending_sales_from(uuid,uuid),public.handover_cashier_queues() to authenticated;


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
  if (tg_op='INSERT' and new.kitchen_financial_revision>0)
    or (tg_op='UPDATE' and new.kitchen_financial_revision>old.kitchen_financial_revision) then
    new.kitchen_stage := 'served';
    return new;
  end if;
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

create or replace function public.kitchen_orders(history_day date default null) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare result jsonb;
begin
  perform public.kitchen_require_chef();
  select coalesce(jsonb_agg(to_jsonb(q) order by q.created_at desc,q.id desc),'[]'::jsonb) into result
  from (
    select * from (
      select o.id::text as id,'table'::text as source,o.created_at,t.label,o.kitchen_items as items,
        o.service_note as note,p.name as waitstaff_name,
        case when o.status in ('served','cancelled') then o.status
          when o.ready_at is not null then 'ready' when k.stage is not null then k.stage else 'new' end as stage,
        case when o.status='cancelled' then 'cancelled' when b.status='finalized' then 'finalized'
          when o.taken_by is null and o.status='served' then 'completed' else 'pending' end as payment_state,
        case when b.status='finalized' then b.updated_at
          when o.status in ('served','cancelled') then coalesce(o.handled_at,o.created_at) else null end as completed_at,
        b.booking_number
      from public.table_orders o join public.dining_tables t on t.id=o.table_id
      left join public.staff_profiles p on p.id=o.taken_by
      left join public.kitchen_order_stages k on k.order_id=o.id
      left join public.pending_sales b on b.service_order_id=o.id and b.status <> 'cancelled'
      where o.kitchen_items <> '[]'::jsonb
      union all
      select d.id::text,'booking',d.created_at,'Booking BL-P-' || lpad(d.booking_number::text,6,'0'),
        d.kitchen_items,null::text,d.booked_by_name,d.kitchen_stage,d.status,
        case when d.status <> 'pending' then d.updated_at else null end,d.booking_number
      from public.pending_sales d where d.service_order_id is null and d.merged_into is null and d.kitchen_items <> '[]'::jsonb
    ) all_orders
    where payment_state='pending' or
      (completed_at at time zone 'Africa/Lagos')::date=coalesce(history_day,(now() at time zone 'Africa/Lagos')::date)
  ) q;
  return result;
end;
$$;

-- Combine compatible booking items while keeping the kitchen stage.
create function public.merge_pending_bookings(booking_key uuid, other_key uuid, expected_version integer, other_version integer) returns void
language plpgsql security definer set search_path='' as $$
declare a public.pending_sales%rowtype; b public.pending_sales%rowtype; combined jsonb; combined_amount numeric; served_food boolean;
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then raise exception 'Cashier access required.'; end if;
  if booking_key=other_key or other_key is null then raise exception 'Choose a different booking.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  perform d.id from public.pending_sales d where d.id in (booking_key,other_key) order by d.id for update;
  select * into a from public.pending_sales where id=booking_key;
  select * into b from public.pending_sales where id=other_key;
  if a.id is null or b.id is null or a.cashier_id<>auth.uid() or b.cashier_id<>auth.uid() or a.status<>'pending' or b.status<>'pending'
    or a.version<>expected_version or b.version<>other_version then raise exception 'Refresh the pending bookings.'; end if;
  if a.waitress_id<>b.waitress_id or a.booked_by<>b.booked_by or a.booked_role<>b.booked_role or a.sale_date<>b.sale_date
    or a.service_order_id is not null or b.service_order_id is not null then raise exception 'Merge bookings with the same waitstaff, business date and booking type.'; end if;
  if (a.kitchen_items<>'[]'::jsonb and a.kitchen_stage not in ('new','served'))
    or (b.kitchen_items<>'[]'::jsonb and b.kitchen_stage not in ('new','served'))
    or (a.kitchen_items<>'[]'::jsonb and b.kitchen_items<>'[]'::jsonb and a.kitchen_stage<>b.kitchen_stage) then
    raise exception 'Keep food tickets in different preparation stages separate until served.';
  end if;
  served_food := (a.kitchen_items<>'[]'::jsonb and a.kitchen_stage='served') or (b.kitchen_items<>'[]'::jsonb and b.kitchen_stage='served');
  if exists(select 1 from public.booking_discounts r where r.status in ('pending','approved')
      and ((r.booking_id=a.id and r.booking_version=a.version) or (r.booking_id=b.id and r.booking_version=b.version))) then
    raise exception 'Resolve discounts before changing the booking items.';
  end if;
  if exists(select 1 from jsonb_to_recordset(a.items||b.items) p(id bigint,unit_price numeric)
     group by p.id having count(distinct p.unit_price)>1) then raise exception 'Menu prices differ. Review the bookings before merging.'; end if;
  select jsonb_agg(jsonb_build_object('id',q.id,'name',q.name,'quantity',q.quantity,'unit_price',q.unit_price) order by q.name,q.id),
    sum(q.quantity*q.unit_price) into combined,combined_amount
  from (select p.id,max(p.name) name,sum(p.quantity) quantity,p.unit_price
    from jsonb_to_recordset(a.items||b.items) p(id bigint,name text,quantity integer,unit_price numeric) group by p.id,p.unit_price) q;
  if jsonb_array_length(combined)>100 then raise exception 'The combined booking has too many different items.'; end if;
  update public.pending_sales set items=combined,amount=combined_amount,
    notes=left(concat_ws(' | ',nullif(a.notes,''),nullif(b.notes,'')),500),updated_at=now(),version=version+1,
    kitchen_financial_revision=kitchen_financial_revision+case when served_food then 1 else 0 end where id=a.id;
  update public.pending_sales set status='cancelled',merged_into=a.id,version=version+1,updated_at=now() where id=b.id;
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
    values(auth.uid(),'MERGE BOOKINGS','pending_sales',a.id::text,jsonb_build_object('source',b.id,'version',b.version),jsonb_build_object('target',a.id,'amount',combined_amount));
end;
$$;

-- Split selected quantities into a second unpaid bill. Kitchen tickets already in preparation stay together.
create function public.split_pending_booking(booking_key uuid, expected_version integer, new_key uuid, quantities jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare d public.pending_sales%rowtype; left_items jsonb; right_items jsonb; left_amount numeric; right_amount numeric;
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then raise exception 'Cashier access required.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  select * into d from public.pending_sales where id=booking_key and cashier_id=auth.uid() for update;
  if not found or d.status<>'pending' or d.version<>expected_version then raise exception 'Refresh the booking.'; end if;
  if new_key is null or new_key=booking_key or d.service_order_id is not null or
    (d.kitchen_items<>'[]'::jsonb and d.kitchen_stage not in ('new','served')) then
    raise exception 'Use split payment for a table bill or food already in preparation.';
  end if;
  if (select count(*) from public.pending_sales where cashier_id=auth.uid() and status='pending')>=50 then
    raise exception 'Your queue is full. Finalize a booking first.'; end if;
  if exists(select 1 from public.booking_discounts a where a.booking_id=d.id and a.booking_version=d.version and a.status in ('pending','approved')) then
    raise exception 'Resolve the discount before splitting this booking.'; end if;
  if jsonb_typeof(quantities) is distinct from 'object' or exists(select 1 from jsonb_each_text(quantities) q
    where q.value !~ '^[0-9]+$' or not exists(select 1 from jsonb_to_recordset(d.items) p(id bigint,quantity integer)
      where p.id::text=q.key and q.value::numeric<=p.quantity)) then raise exception 'Check the quantities assigned to the second bill.'; end if;
  with allocation as (select p.*,coalesce((quantities->>p.id::text)::int,0) moved from jsonb_to_recordset(d.items) p(id bigint,name text,quantity int,unit_price numeric))
  select jsonb_agg(jsonb_build_object('id',id,'name',name,'quantity',quantity-moved,'unit_price',unit_price) order by name,id) filter(where quantity>moved),
    jsonb_agg(jsonb_build_object('id',id,'name',name,'quantity',moved,'unit_price',unit_price) order by name,id) filter(where moved>0),
    sum((quantity-moved)*unit_price),sum(moved*unit_price)
  into left_items,right_items,left_amount,right_amount from allocation;
  if left_amount<=0 or right_amount<=0 then raise exception 'Both bills must contain at least one item.'; end if;
  update public.pending_sales set items=left_items,amount=left_amount,version=version+1,updated_at=now(),
    kitchen_financial_revision=kitchen_financial_revision+case when d.kitchen_stage='served' then 1 else 0 end where id=d.id;
  insert into public.pending_sales(id,cashier_id,shift_id,booked_by,booked_role,waitress_id,sale_date,notes,items,amount,kitchen_financial_revision)
  values(new_key,d.cashier_id,d.shift_id,d.booked_by,d.booked_role,d.waitress_id,d.sale_date,d.notes,right_items,right_amount,
    case when d.kitchen_stage='served' then 1 else 0 end);
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
    values(auth.uid(),'SPLIT BOOKING','pending_sales',d.id::text,jsonb_build_object('amount',d.amount),jsonb_build_object('new_booking',new_key,'remaining_amount',left_amount,'new_amount',right_amount));
  return new_key;
end;
$$;

create function public.notify_overdue_bookings() returns void
language plpgsql security definer set search_path='' as $$
declare d public.pending_sales%rowtype;
begin
  for d in select * from public.pending_sales
    where status='pending' and overdue_alert_at is null and created_at<=now()-interval '30 minutes'
      order by id for update skip locked
  loop
    update public.pending_sales set overdue_alert_at=now() where id=d.id;
    perform public.push_staff_notice('personal','pending-sale-changed','Booking overdue',
      'Booking BL-P-'||lpad(d.booking_number::text,6,'0')||' has been unpaid for 30 minutes.','pending-sales',d.id::text,d.cashier_id);
    if d.booked_role='server' and d.booked_by<>d.cashier_id then
      perform public.push_staff_notice('personal','pending-sale-changed','Booking overdue',
        'Booking BL-P-'||lpad(d.booking_number::text,6,'0')||' has been unpaid for 30 minutes.','pending-sales',d.id::text,d.booked_by);
    end if;
  end loop;
end;
$$;

create function public.alert_overdue_bookings() returns void language plpgsql security definer set search_path='' as $$
begin
  if coalesce(public.staff_role_for('sales'),'') in ('cashier','server') then perform public.notify_overdue_bookings(); end if;
end;
$$;
revoke all on function public.notify_overdue_bookings() from public,anon,authenticated;
select cron.schedule('pending-booking-overdue','* * * * *','select public.notify_overdue_bookings()');


create table public.sale_refund_requests (
  id bigint generated always as identity primary key,
  sale_id uuid not null unique references public.sales(id),
  reason text not null check(length(reason) between 1 and 300),
  requested_by uuid not null references public.staff_profiles(id),
  requested_at timestamptz not null default now(),
  status text not null default 'pending' check(status in ('pending','approved','rejected')),
  decided_by uuid references public.staff_profiles(id),
  decided_at timestamptz
);
alter table public.sale_refund_requests enable row level security;
revoke all on public.sale_refund_requests from public,anon,authenticated;

create function public.record_full_refund(target_sale uuid, explanation text) returns void
language plpgsql security definer set search_path='' as $$
declare s public.sales%rowtype;
begin
  if coalesce(public.staff_role_for('sales'),'') not in ('admin','manager') then raise exception 'Sales management access required.'; end if;
  if length(trim(coalesce(explanation,''))) not between 1 and 300 then raise exception 'Enter the refund reason.'; end if;
  select * into s from public.sales where id=target_sale for update;
  if not found then raise exception 'Sale unavailable.'; end if;
  if s.voided then raise exception 'This sale has already been voided or refunded.'; end if;
  if exists(select 1 from public.sale_refund_requests r where r.sale_id=s.id and r.status='pending' and r.requested_by=auth.uid()) then
    raise exception 'Another authorized manager must review your refund request.';
  end if;
  update public.sales set voided=true,refund_at=now(),refund_reason=trim(explanation),refund_by=auth.uid() where id=s.id;
  update public.sale_refund_requests set status='approved',decided_by=auth.uid(),decided_at=now()
    where sale_id=s.id and status='pending';
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
    values(auth.uid(),'FULL REFUND','sales',s.id::text,to_jsonb(s),jsonb_build_object('amount',s.amount,'reason',trim(explanation)));
end;
$$;

create function public.record_pos_reconciliation(day_to_check date, counted jsonb, explanation text) returns void
language plpgsql security definer set search_path='' as $$
declare expected jsonb;
begin
  perform public.require_inventory_control('day_close');
  if day_to_check is null or day_to_check>(now() at time zone 'Africa/Lagos')::date then raise exception 'Choose a valid business day.'; end if;
  perform public.require_open_business_day(day_to_check);
  if jsonb_typeof(counted) is distinct from 'object' or length(coalesce(explanation,''))>300 then raise exception 'Check the counted amounts and note.'; end if;
  select jsonb_object_agg(t.id::text,coalesce((select sum(p.amount) from public.day_payment_lines(day_to_check) p where p.terminal_id=t.id),0))
  into expected from public.pos_terminals t;
  if exists(select 1 from jsonb_each(expected) e where jsonb_typeof(counted->e.key) is distinct from 'number'
    or (counted->>e.key)::numeric<0 or (counted->>e.key)::numeric<>round((counted->>e.key)::numeric,2))
    or (select count(*) from jsonb_object_keys(counted))<>(select count(*) from jsonb_object_keys(expected)) then
    raise exception 'Enter an actual amount for every POS machine.'; end if;
  if counted<>expected and length(trim(coalesce(explanation,'')))=0 then raise exception 'Add a note explaining POS differences.'; end if;
  insert into public.pos_reconciliations(business_day,expected,actual,note,recorded_by)
    values(day_to_check,expected,counted,trim(coalesce(explanation,'')),auth.uid());
end;
$$;

revoke all on function public.request_booking_discount(uuid,integer,numeric,text),public.list_booking_discounts(),
 public.decide_booking_discount(bigint,boolean),public.handover_pending_sales(uuid),public.merge_pending_bookings(uuid,uuid,integer,integer),
 public.split_pending_booking(uuid,integer,uuid,jsonb),public.alert_overdue_bookings(),public.record_full_refund(uuid,text),
 public.record_pos_reconciliation(date,jsonb,text) from public,anon,authenticated;
grant execute on function public.request_booking_discount(uuid,integer,numeric,text),public.list_booking_discounts(),
 public.decide_booking_discount(bigint,boolean),public.handover_pending_sales(uuid),public.merge_pending_bookings(uuid,uuid,integer,integer),
 public.split_pending_booking(uuid,integer,uuid,jsonb),public.alert_overdue_bookings(),public.record_full_refund(uuid,text),
 public.record_pos_reconciliation(date,jsonb,text) to authenticated;


create function public.request_sale_refund(target_sale uuid, explanation text) returns void
language plpgsql security definer set search_path='' as $$
declare s public.sales%rowtype; manager_id uuid;
begin
  if public.staff_role_for('sales') is distinct from 'cashier' then raise exception 'Cashier access required.'; end if;
  if length(trim(coalesce(explanation,''))) not between 1 and 300 then raise exception 'Enter a refund reason.'; end if;
  select * into s from public.sales where id=target_sale and recorded_by=auth.uid() for update;
  if not found or s.voided then raise exception 'This sale cannot be refunded.'; end if;
  insert into public.sale_refund_requests(sale_id,reason,requested_by) values(s.id,trim(explanation),auth.uid())
  on conflict(sale_id) do nothing;
  if not found then raise exception 'A refund request already exists for this sale.'; end if;
  for manager_id in select p.id from public.staff_profiles p where p.status='active' and
    ((p.role='admin' or p.deputy_administrator) or ('manager'=any(public.staff_workspace_roles(p)) and p.manager_access_enabled and not 'sales'=any(p.manager_access_revoked)))
  loop
    perform public.push_staff_notice('personal','refund-request','Refund approval requested',
      'A full refund request requires review.','refund-requests',s.id::text,manager_id);
  end loop;
end;
$$;

create function public.list_sale_refund_requests() returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare role_name text:=public.staff_role_for('sales');
begin
  if coalesce(role_name,'') not in ('cashier','admin','manager') then raise exception 'Sales access required.'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(q) order by q.requested_at desc),'[]'::jsonb) from (
    select r.id,r.sale_id,r.status,r.reason,r.requested_at,s.sale_number,s.amount,p.name cashier_name,s.voided
    from public.sale_refund_requests r join public.sales s on s.id=r.sale_id
    join public.staff_profiles p on p.id=r.requested_by
    where (role_name in ('admin','manager') or r.requested_by=auth.uid())
  ) q);
end;
$$;

create function public.decide_sale_refund(request_key bigint, approved boolean) returns void
language plpgsql security definer set search_path='' as $$
declare r public.sale_refund_requests%rowtype; s public.sales%rowtype;
begin
  if coalesce(public.staff_role_for('sales'),'') not in ('admin','manager') then raise exception 'Sales management access required.'; end if;
  if approved is null then raise exception 'Choose approve or reject.'; end if;
  select * into r from public.sale_refund_requests where id=request_key;
  if not found then raise exception 'Refund request unavailable.'; end if;
  select * into s from public.sales where id=r.sale_id for update;
  select * into r from public.sale_refund_requests where id=request_key for update;
  if r.status<>'pending' or s.voided then raise exception 'This refund request is no longer current.'; end if;
  if r.requested_by=auth.uid() then raise exception 'Another authorized manager must review your refund request.'; end if;
  if approved then perform public.record_full_refund(s.id,r.reason); end if;
  update public.sale_refund_requests set status=case when approved then 'approved' else 'rejected' end,
    decided_by=auth.uid(),decided_at=now() where id=r.id;
  perform public.push_staff_notice('personal','refund-decision','Refund request reviewed',
    case when approved then 'Refund approved and recorded.' else 'Refund declined.' end,'refund-requests',s.id::text,r.requested_by);
end;
$$;
revoke all on function public.request_sale_refund(uuid,text),public.list_sale_refund_requests(),public.decide_sale_refund(bigint,boolean) from public,anon,authenticated;
grant execute on function public.request_sale_refund(uuid,text),public.list_sale_refund_requests(),public.decide_sale_refund(bigint,boolean) to authenticated;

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
      when 'refund-request' then workspace in ('admin','deputy_administrator','manager')
        and (workspace<>'manager' or (person.manager_access_enabled and not 'sales'=any(person.manager_access_revoked)))
      when 'refund-decision' then workspace='cashier'
      when 'discount-request' then workspace in ('admin','deputy_administrator','manager')
        and (workspace<>'manager' or (person.manager_access_enabled and not 'sales'=any(person.manager_access_revoked)))
      when 'discount-decision' then workspace='cashier'
      when 'pending-sale-changed' then workspace in ('cashier','server')
      when 'kitchen-order' then workspace='chef'
      when 'kitchen-order-changed' then workspace='chef'
      when 'game-session-ended' then workspace='snooker_attendant'
      when 'service-food-ready' then workspace in ('server','cashier')
      else false end
$$;

create or replace function public.enqueue_staff_order_push() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind not in ('table-order','table-bill','pending-sale','pending-sale-changed',
    'kitchen-order','kitchen-order-changed','service-food-ready','game-session-ended','discount-request','discount-decision','refund-request','refund-decision') then return new; end if;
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

create or replace function public.set_business_day_close(day_to_check date, decision text, reason text default '')
returns void language plpgsql security definer set search_path = '' as $$
declare
  last_event text;
  day_summary jsonb;
  explanation text := trim(coalesce(reason,''));
begin
  if decision='reopened' then
    if public.staff_role() is distinct from 'admin' then raise exception 'Only an administrator can reopen a closed day.'; end if;
  elsif decision='closed' then
    perform public.require_inventory_control('day_close');
  else
    raise exception 'Choose close or reopen.';
  end if;
  if day_to_check is null or not isfinite(day_to_check) or day_to_check > (now() at time zone 'Africa/Lagos')::date
    or length(explanation)>300 then raise exception 'Choose an Ibadan business date and a note of up to 300 characters.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('business-day:' || day_to_check::text,0));
  select e.event into last_event from public.business_day_close_events e where e.business_day=day_to_check order by e.id desc limit 1;
  if last_event=decision then return; end if;
  if decision='reopened' then
    if last_event is distinct from 'closed' then raise exception 'This day is already open.'; end if;
    if explanation='' then raise exception 'Enter a reason for reopening the day.'; end if;
  else
    day_summary := public.business_day_status_snapshot(day_to_check);
    if explanation='' and (
      (day_summary->>'pending_sales')::int > 0
      or exists(select 1 from jsonb_to_recordset(day_summary#>'{pos,terminals}') t(id smallint,total numeric)
        where (t.total<>0 or day_summary->'pos_reconciliation'<>'null'::jsonb) and ((day_summary#>>array['pos_reconciliation','actual',t.id::text])::numeric is distinct from t.total
          or (day_summary#>>array['pos_reconciliation','expected',t.id::text])::numeric is distinct from t.total))
      or (day_summary->>'pending_counts')::int > 0 or (day_summary->>'open_orders')::int > 0
      or (day_summary->>'unresolved_bills')::int > 0
      or (day_summary#>>'{cash,variance}')::numeric is distinct from 0
      or (day_summary#>>'{cash,cash_sales}')::numeric is distinct from coalesce((day_summary#>>'{payments,Cash}')::numeric,0)
    ) then raise exception 'Add a close note for missing or changed cash/POS reconciliation, payment variance, or pending work.'; end if;
  end if;
  insert into public.business_day_close_events(business_day,event,note,summary,actor)
  values(day_to_check,decision,explanation,day_summary,auth.uid());
end;
$$;

create or replace function public.staff_workspace_pending_counts()
returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when public.staff_role() is null then '{}'::jsonb else jsonb_build_object(
    'Discount Approvals',(select count(*) from public.booking_discounts a join public.pending_sales d on d.id=a.booking_id
      where public.staff_role_for('sales') in ('admin','manager') and a.status='pending' and d.status='pending' and a.booking_version=d.version),
    'Refund Requests',(select count(*) from public.sale_refund_requests r join public.sales s on s.id=r.sale_id
      where not s.voided and r.status='pending' and (public.staff_role_for('sales') in ('admin','manager') or
        (public.staff_role_for('sales')='cashier' and r.requested_by=auth.uid()))),
    'Pending Sales', (select count(*) from public.list_pending_sales() where public.staff_role_for('sales')='cashier'),
    'Pending Bookings', (select count(*) from public.list_pending_sales() where public.staff_role_for('sales')='server'),
    -- Count the exact queue returned to the Table Bills and My Table Orders pages.
    'Service Orders', (select count(*) from public.service_order_queue()
      where public.staff_role_for('sales')='cashier'),
    'My Table Orders', (select count(*) from public.service_order_queue()
      where public.staff_role_for('sales')='server' and stage <> 'cancelled'
        and bill_state is distinct from 'finalized'),
    'Table Orders', (select count(*) from public.table_orders where status in ('pending','accepted')
      and public.staff_role_for('orders') in ('admin','manager','cashier','staff','server')),
    'Bill Requests', (select count(*) from public.table_bill_requests where handled_at is null
      and public.staff_role_for('orders') in ('admin','manager','cashier','staff','server')),
    'Kitchen Orders', (select count(*) from jsonb_array_elements(case when public.staff_role()='chef' then public.kitchen_orders(null) else '[]'::jsonb end) q where q->>'payment_state'='pending'),
    'Reservations', (select count(*) from public.reservations where status='pending'
      and public.staff_role_for('reservations') in ('admin','manager','cashier','staff')),
    'Stock Alerts', (select count(*) from public.inventory where archived_at is null and (quantity=0 or (quantity>0 and needs_restock))
      and public.staff_role_for('stock') in ('admin','manager')),
    'Kitchen Stock', (select count(*) from public.inventory i where i.archived_at is null
      and (i.quantity=0 or (i.quantity>0 and i.needs_restock)) and public.staff_role()='chef' and public.kitchen_owns_stock(i.id)),
    'Stock Counts', (select count(*) from public.inventory_counts c
      join public.staff_profiles p on p.id=c.submitted_by where c.status='pending'
      and public.staff_role_for('stock_counts') in ('admin','manager')),
    'Messages', (select count(*) from public.staff_message_recipients where staff_id=auth.uid() and read_at is null),
    'Payroll', (select count(*) from public.payroll_entries where staff_id=auth.uid() and kind='payment' and acknowledged_at is null),
    'Email Delivery', (select count(*) from public.staff_email_delivery_log()
      where delivery_status in ('queued','retrying','delivery_delayed'))
  ) end
$$;

commit;
