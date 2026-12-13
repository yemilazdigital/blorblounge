begin;

create or replace function public.manager_permission_keys() returns text[]
language sql immutable set search_path = '' as $$
  select array['sales','reservations','orders','programme','gallery','team','roster','stock','reports',
    'audit','menu','accounts','attendance','shortfalls','inventory_purchases','daily_profit','stock_losses',
    'cost_history','stock_counts','cash_reconciliation']::text[]
$$;

alter table public.staff_profiles alter column manager_access_revoked set default
  array['inventory_purchases','daily_profit','stock_losses','cost_history','stock_counts','cash_reconciliation']::text[];
do $$
declare has_email_trigger boolean;
begin
  select exists (select 1 from pg_trigger
    where tgrelid = 'public.staff_profiles'::regclass and tgname = 'queue_staff_email' and tgenabled = 'O')
  into has_email_trigger;
  if has_email_trigger then alter table public.staff_profiles disable trigger queue_staff_email; end if;
  update public.staff_profiles set manager_access_revoked =
    manager_access_revoked || array['cost_history','stock_counts','cash_reconciliation']::text[];
  if has_email_trigger then alter table public.staff_profiles enable trigger queue_staff_email; end if;
end;
$$;

create function public.require_inventory_control(permission text) returns void
language plpgsql stable set search_path = '' as $$
begin
  if coalesce(public.staff_role_for(permission),'') not in ('admin','manager') then
    raise exception 'You do not have access to this section.';
  end if;
end;
$$;

create function public.missing_inventory_costs() returns table (
  item_id bigint, item_name text, stock_unit text, menu_items text[]
) language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('inventory_purchases');
  return query select i.id,i.name,i.unit,
    array(select m.name from public.menu_stock_links l join public.menu_items m on m.id=l.menu_item_id
      where l.inventory_id=i.id order by m.name,m.id)
  from public.inventory i
  where i.archived_at is null and public.resolve_inventory_unit_cost(i.id,i.unit) is null
  order by i.name,i.id;
end;
$$;

create table public.inventory_cost_history (
  id bigint generated always as identity primary key,
  item_id bigint not null,
  item_name text not null,
  stock_unit text not null,
  old_cost numeric(12,2),
  new_cost numeric(12,2) not null,
  source text not null check (source in ('Stock cost edit','Supplier purchase')),
  changed_by uuid not null references public.staff_profiles(id),
  changed_at timestamptz not null default clock_timestamp()
);
create index inventory_cost_history_date on public.inventory_cost_history(changed_at);
alter table public.inventory_cost_history enable row level security;
revoke all on public.inventory_cost_history from public, anon, authenticated;

-- Resolve the effective cost before each write, while the caller still holds the stock row lock.
create function public.log_inventory_cost_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  previous_cost numeric;
  item_label text;
  change_source text;
begin
  if tg_table_name = 'inventory_unit_costs' and tg_op = 'INSERT' and exists (
    select 1 from public.inventory_unit_costs where item_id = new.item_id
  ) then
    -- An upsert also fires BEFORE UPDATE. Save only one history row.
    return new;
  end if;
  previous_cost := public.resolve_inventory_unit_cost(new.item_id,new.stock_unit);
  if previous_cost is not distinct from new.unit_cost then return new; end if;
  select name into item_label from public.inventory where id = new.item_id;
  change_source := case tg_table_name when 'inventory_purchases' then 'Supplier purchase' else 'Stock cost edit' end;
  insert into public.inventory_cost_history (item_id,item_name,stock_unit,old_cost,new_cost,source,changed_by)
  values (new.item_id,item_label,new.stock_unit,previous_cost,new.unit_cost,change_source,auth.uid());
  return new;
end;
$$;
create trigger log_manual_inventory_cost before insert or update on public.inventory_unit_costs
for each row execute function public.log_inventory_cost_change();
create trigger log_purchased_inventory_cost before insert on public.inventory_purchases
for each row execute function public.log_inventory_cost_change();

create function public.inventory_cost_history_report(start_day date,end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('cost_history',start_day,end_day);
  return (select coalesce(jsonb_agg(to_jsonb(entry) order by entry.changed_at desc,entry.id desc),'[]'::jsonb)
    from (
      select h.id,h.item_name,h.stock_unit,h.old_cost,h.new_cost,h.source,p.name as changed_by,h.changed_at
      from public.inventory_cost_history h join public.staff_profiles p on p.id=h.changed_by
      where h.changed_at >= (start_day::timestamp at time zone 'Africa/Lagos')
        and h.changed_at < ((end_day+1)::timestamp at time zone 'Africa/Lagos')
    ) entry);
end;
$$;

create table public.inventory_invoices (
  id uuid primary key,
  supplier text not null,
  reference text not null,
  recorded_by uuid not null references public.staff_profiles(id),
  recorded_at timestamptz not null default clock_timestamp(),
  lines jsonb not null
);
create unique index inventory_invoices_supplier_ref on public.inventory_invoices(lower(supplier),lower(reference));
alter table public.inventory_invoices enable row level security;
revoke all on public.inventory_invoices from public, anon, authenticated;
alter table public.inventory_purchases add column invoice_id uuid references public.inventory_invoices(id);

create function public.record_inventory_invoice(invoice_key uuid, supplier_name text, invoice_reference text, invoice_lines jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  normalized jsonb;
  previous public.inventory_invoices%rowtype;
  line record;
  movement bigint;
begin
  perform public.require_inventory_control('inventory_purchases');
  perform public.require_inventory_control('stock');
  if invoice_key is null or length(trim(coalesce(supplier_name,''))) not between 1 and 120
    or length(trim(coalesce(invoice_reference,''))) not between 1 and 120
    or jsonb_typeof(invoice_lines) is distinct from 'array' then
    raise exception 'Enter the supplier, invoice reference and purchased items.';
  end if;
  if jsonb_array_length(invoice_lines) not between 1 and 100 then
    raise exception 'Enter between 1 and 100 invoice items.';
  end if;
  select jsonb_agg(to_jsonb(item) order by item.stock_item) into normalized
  from jsonb_to_recordset(invoice_lines) as item(stock_item bigint, quantity numeric, unit_cost numeric);
  if exists (select 1 from jsonb_to_recordset(normalized) as item(stock_item bigint, quantity numeric, unit_cost numeric)
    group by item.stock_item having item.stock_item is null or count(*) > 1) then
    raise exception 'Choose a stock item for every line. Combine duplicate items on one line.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('inventory-invoice:' || invoice_key::text,0));
  select * into previous from public.inventory_invoices where id=invoice_key;
  if found then
    if previous.recorded_by=auth.uid() and previous.supplier=trim(supplier_name)
      and previous.reference=trim(invoice_reference) and previous.lines=normalized then return invoice_key; end if;
    raise exception 'This submission already saved a different invoice.';
  end if;
  insert into public.inventory_invoices (id,supplier,reference,recorded_by,lines)
  values (invoice_key,trim(supplier_name),trim(invoice_reference),auth.uid(),normalized)
  on conflict do nothing;
  if not found then raise exception 'This supplier invoice reference has already been recorded.'; end if;
  -- Sorted to match the lock order used by sales and stock counts.
  for line in select * from jsonb_to_recordset(normalized) as item(stock_item bigint,quantity numeric,unit_cost numeric)
    order by stock_item
  loop
    movement := public.record_inventory_purchase(gen_random_uuid(),line.stock_item,line.quantity,line.unit_cost,
      supplier_name,invoice_reference);
    update public.inventory_purchases
    set invoice_id=invoice_key, recorded_at=(select recorded_at from public.inventory_invoices where id=invoice_key)
    where movement_id=movement;
  end loop;
  return invoice_key;
end;
$$;

create or replace function public.inventory_purchases_report(start_day date,end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('inventory_purchases',start_day,end_day);
  return (with entries as (
    select movement_id,item_name,stock_unit,supplier,reference,quantity,unit_cost,recorded_at,invoice_id,
      round(quantity*unit_cost,2) as total
    from public.inventory_purchases
    where recorded_at >= (start_day::timestamp at time zone 'Africa/Lagos')
      and recorded_at < ((end_day+1)::timestamp at time zone 'Africa/Lagos')
  ), invoices as (
    select invoice_id,supplier,reference,min(recorded_at) as recorded_at,count(*) as items,sum(total) as total
    from entries where invoice_id is not null group by invoice_id,supplier,reference
  )
  select jsonb_build_object('total',coalesce(sum(e.total),0),
    'entries',coalesce(jsonb_agg(to_jsonb(e) order by e.recorded_at desc,e.movement_id desc),'[]'::jsonb),
    'invoices',(select coalesce(jsonb_agg(to_jsonb(i) order by i.recorded_at desc,i.invoice_id),'[]'::jsonb) from invoices i))
  from entries e);
end;
$$;

create table public.inventory_counts (
  id uuid primary key,
  business_day date not null,
  lines jsonb not null,
  submitted_by uuid not null references public.staff_profiles(id),
  submitted_at timestamptz not null default clock_timestamp(),
  status text not null default 'pending' check (status in ('pending','applied','discarded')),
  reviewed_by uuid references public.staff_profiles(id),
  reviewed_at timestamptz
);
create index inventory_counts_recent on public.inventory_counts(submitted_at desc);
alter table public.inventory_counts enable row level security;
revoke all on public.inventory_counts from public, anon, authenticated;

create function public.inventory_count_candidates() returns table (
  item_id bigint,item_name text,stock_unit text,expected numeric,revision bigint
) language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('stock_counts');
  return query select i.id,i.name,i.unit,i.quantity,
    (select max(m.id) from public.stock_movements m where m.item_id=i.id)
  from public.inventory i where i.archived_at is null order by i.name,i.id;
end;
$$;
create index if not exists stock_movements_item_revision on public.stock_movements(item_id,id desc);

create function public.submit_inventory_count(count_key uuid, counted_day date, counted_items jsonb)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  normalized jsonb;
  saved_lines jsonb;
  previous public.inventory_counts%rowtype;
begin
  perform public.require_inventory_control('stock_counts');
  if count_key is null or counted_day is null or not isfinite(counted_day)
    or counted_day > (now() at time zone 'Africa/Lagos')::date
    or jsonb_typeof(counted_items) is distinct from 'array' then
    raise exception 'Choose an Ibadan business date and enter the counted quantities.';
  end if;
  if jsonb_array_length(counted_items) not between 1 and 500 then raise exception 'Enter 1 to 500 counted items.'; end if;
  if exists (select 1 from jsonb_to_recordset(counted_items) as line(item_id bigint,stock_unit text,expected numeric,revision bigint,counted numeric)
    where line.item_id is null or line.stock_unit is null or line.expected is null or line.expected < 0 or line.expected > 999999999.999
      or line.expected <> round(line.expected,3) or line.counted is null or line.counted < 0
      or line.counted > 999999999.999 or line.counted <> round(line.counted,3))
    or (select count(distinct line.item_id) from jsonb_to_recordset(counted_items) as line(item_id bigint))
      <> jsonb_array_length(counted_items) then
    raise exception 'Use one count per item, with a nonnegative quantity and up to three decimal places.';
  end if;
  select jsonb_agg(to_jsonb(line) order by line.item_id) into normalized
  from jsonb_to_recordset(counted_items) as line(item_id bigint,stock_unit text,expected numeric,revision bigint,counted numeric);
  perform pg_advisory_xact_lock(hashtextextended('inventory-count:' || count_key::text,0));
  select * into previous from public.inventory_counts where id=count_key;
  if found then
    if previous.submitted_by=auth.uid() and previous.business_day=counted_day
      and (select jsonb_agg(line - 'item_name' order by (line->>'item_id')::bigint)
        from jsonb_array_elements(previous.lines) line) = normalized then
      return count_key;
    end if;
    raise exception 'This submission already saved a different count.';
  end if;
  select jsonb_agg(to_jsonb(line) || jsonb_build_object('item_name',i.name) order by line.item_id) into saved_lines
  from jsonb_to_recordset(normalized) as line(item_id bigint,stock_unit text,expected numeric,revision bigint,counted numeric)
  join public.inventory i on i.id=line.item_id and i.archived_at is null
    and i.unit=line.stock_unit and i.quantity=line.expected and line.revision is not distinct from
      (select max(m.id) from public.stock_movements m where m.item_id=i.id);
  if saved_lines is null or jsonb_array_length(saved_lines) <> jsonb_array_length(counted_items) then
    raise exception 'Stock changed while counting. Reload stock balances and recount before submitting.';
  end if;
  insert into public.inventory_counts (id,business_day,lines,submitted_by)
  values (count_key,counted_day,saved_lines,auth.uid());
  return count_key;
end;
$$;

create function public.review_inventory_count(count_key uuid, decision text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  count_record public.inventory_counts%rowtype;
  line record;
  product public.inventory%rowtype;
  variance numeric;
begin
  perform public.require_inventory_control('stock_counts');
  perform public.require_inventory_control('stock');
  if decision is null or decision not in ('applied','discarded') then raise exception 'Choose a valid review action.'; end if;
  select * into count_record from public.inventory_counts where id=count_key for update;
  if not found then raise exception 'Stock count not found.'; end if;
  if count_record.status=decision then return; end if;
  if count_record.status <> 'pending' then raise exception 'This count has already been reviewed.'; end if;
  if decision='applied' then
    for line in select * from jsonb_to_recordset(count_record.lines)
      as item(item_id bigint,stock_unit text,expected numeric,revision bigint,counted numeric) order by item_id
    loop
      select * into product from public.inventory where id=line.item_id and archived_at is null for update;
      if not found or product.unit is distinct from line.stock_unit or product.quantity is distinct from line.expected or line.revision is distinct from
        (select max(m.id) from public.stock_movements m where m.item_id=line.item_id) then
        raise exception 'Stock has moved since this count. Discard it and submit a fresh count.';
      end if;
      variance := line.counted - product.quantity;
      if variance <> 0 then
        update public.inventory set quantity=line.counted where id=line.item_id;
        insert into public.stock_movements(item_id,delta,balance,reason,actor,loss_key)
        values(line.item_id,variance,line.counted,'Stock count ' || count_record.business_day || ' · ' || left(count_key::text,8),
          auth.uid(),case when variance < 0 then gen_random_uuid() end);
      end if;
    end loop;
  end if;
  update public.inventory_counts set status=decision,reviewed_by=auth.uid(),reviewed_at=clock_timestamp() where id=count_key;
end;
$$;

create function public.inventory_counts_report() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('stock_counts');
  return (select coalesce(jsonb_agg(to_jsonb(count_entry) order by count_entry.submitted_at desc),'[]'::jsonb)
    from (
      select c.id,c.business_day,c.status,c.submitted_at,p.name as submitted_by,reviewer.name as reviewed_by,
        (select jsonb_agg(jsonb_build_object('name',line.item_name,'unit',line.stock_unit,
          'expected',line.expected,'counted',line.counted,'variance',line.counted-line.expected) order by line.item_name,line.item_id)
          from jsonb_to_recordset(c.lines) as line(item_id bigint,item_name text,stock_unit text,expected numeric,counted numeric)) as lines
      from public.inventory_counts c join public.staff_profiles p on p.id=c.submitted_by
      left join public.staff_profiles reviewer on reviewer.id=c.reviewed_by
      order by c.submitted_at desc limit 30
    ) count_entry);
end;
$$;

create table public.cash_reconciliations (
  id uuid primary key,
  business_day date not null,
  opening_float numeric(12,2) not null,
  cash_added numeric(12,2) not null,
  cash_removed numeric(12,2) not null,
  cash_sales numeric not null,
  counted numeric(12,2) not null,
  note text not null,
  recorded_by uuid not null references public.staff_profiles(id),
  recorded_at timestamptz not null default clock_timestamp()
);
create index cash_reconciliations_business_day on public.cash_reconciliations(business_day,recorded_at desc);
alter table public.cash_reconciliations enable row level security;
revoke all on public.cash_reconciliations from public, anon, authenticated;

create function public.cash_sales_for_reconciliation(business_day date) returns numeric
language sql stable set search_path = '' as $$
  select coalesce(sum(amount),0) from public.sales
  where sale_date=business_day and payment='Cash' and not voided
$$;

create function public.cash_reconciliation_day(day_to_check date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('cash_reconciliation');
  return jsonb_build_object('cash_sales',public.cash_sales_for_reconciliation(day_to_check),
    'entries',(select coalesce(jsonb_agg(to_jsonb(entry) order by entry.recorded_at desc),'[]'::jsonb)
      from (
        select r.opening_float,r.cash_added,r.cash_removed,r.cash_sales,r.counted,r.note,r.recorded_at,p.name as recorded_by,
          r.opening_float+r.cash_sales+r.cash_added-r.cash_removed as expected,
          r.counted-(r.opening_float+r.cash_sales+r.cash_added-r.cash_removed) as variance
        from public.cash_reconciliations r join public.staff_profiles p on p.id=r.recorded_by
        where r.business_day=day_to_check order by r.recorded_at desc limit 20
      ) entry));
end;
$$;

create function public.record_cash_reconciliation(reconciliation_key uuid, day_to_check date, opening numeric,
  added numeric, removed numeric, cash_counted numeric, explanation text default '')
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  previous public.cash_reconciliations%rowtype;
  expected_sales numeric;
begin
  perform public.require_inventory_control('cash_reconciliation');
  if reconciliation_key is null or day_to_check is null or not isfinite(day_to_check)
    or day_to_check > (now() at time zone 'Africa/Lagos')::date or length(trim(coalesce(explanation,''))) > 300
    or exists (select 1 from unnest(array[opening,added,removed,cash_counted]) amount
      where amount is null or amount < 0 or amount > 9999999999.99 or amount <> round(amount,2)) then
    raise exception 'Enter an Ibadan business date and valid nonnegative cash amounts.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cash-reconciliation:' || reconciliation_key::text,0));
  select * into previous from public.cash_reconciliations where id=reconciliation_key;
  if found then
    if previous.recorded_by=auth.uid() and previous.business_day=day_to_check and previous.opening_float=opening
      and previous.cash_added=added and previous.cash_removed=removed and previous.counted=cash_counted
      and previous.note=trim(coalesce(explanation,'')) then return reconciliation_key; end if;
    raise exception 'This submission already saved a different reconciliation.';
  end if;
  expected_sales := public.cash_sales_for_reconciliation(day_to_check);
  if opening+expected_sales+added-removed < 0 then raise exception 'Cash removed exceeds expected cash in the drawer.'; end if;
  insert into public.cash_reconciliations (id,business_day,opening_float,cash_added,cash_removed,cash_sales,counted,note,recorded_by)
  values (reconciliation_key,day_to_check,opening,added,removed,expected_sales,cash_counted,trim(coalesce(explanation,'')),auth.uid());
  return reconciliation_key;
end;
$$;

revoke all on function public.require_inventory_control(text), public.missing_inventory_costs(), public.log_inventory_cost_change(),
  public.inventory_cost_history_report(date,date), public.record_inventory_invoice(uuid,text,text,jsonb),
  public.inventory_count_candidates(), public.submit_inventory_count(uuid,date,jsonb), public.review_inventory_count(uuid,text),
  public.inventory_counts_report(), public.cash_sales_for_reconciliation(date), public.cash_reconciliation_day(date),
  public.record_cash_reconciliation(uuid,date,numeric,numeric,numeric,numeric,text)
  from public, anon, authenticated;
grant execute on function public.missing_inventory_costs(), public.inventory_cost_history_report(date,date),
  public.record_inventory_invoice(uuid,text,text,jsonb), public.inventory_count_candidates(),
  public.submit_inventory_count(uuid,date,jsonb), public.review_inventory_count(uuid,text), public.inventory_counts_report(),
  public.cash_reconciliation_day(date), public.record_cash_reconciliation(uuid,date,numeric,numeric,numeric,numeric,text)
  to authenticated;

commit;
