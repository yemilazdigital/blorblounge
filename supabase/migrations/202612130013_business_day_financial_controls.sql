begin;

create or replace function public.manager_permission_keys() returns text[]
language sql immutable set search_path = '' as $$
  select array['sales','reservations','orders','programme','gallery','team','roster','stock','reports',
    'audit','menu','accounts','attendance','shortfalls','inventory_purchases','daily_profit','stock_losses',
    'cost_history','stock_counts','cash_reconciliation','day_close','operating_expenses','supplier_balances','purchase_corrections']::text[]
$$;
alter table public.staff_profiles alter column manager_access_revoked set default array[
  'inventory_purchases','daily_profit','stock_losses','cost_history','stock_counts','cash_reconciliation',
  'day_close','operating_expenses','supplier_balances','purchase_corrections']::text[];
do $$
declare has_email_trigger boolean;
begin
  select exists (select 1 from pg_trigger
    where tgrelid='public.staff_profiles'::regclass and tgname='queue_staff_email' and tgenabled='O')
  into has_email_trigger;
  if has_email_trigger then alter table public.staff_profiles disable trigger queue_staff_email; end if;
  update public.staff_profiles set manager_access_revoked = manager_access_revoked ||
    array['day_close','operating_expenses','supplier_balances','purchase_corrections']::text[];
  if has_email_trigger then alter table public.staff_profiles enable trigger queue_staff_email; end if;
end;
$$;

create table public.business_day_close_events (
  id bigint generated always as identity primary key,
  business_day date not null,
  event text not null check (event in ('closed','reopened')),
  note text not null check (length(note) <= 300),
  summary jsonb,
  actor uuid not null references public.staff_profiles(id),
  recorded_at timestamptz not null default clock_timestamp()
);
create index business_day_close_events_day on public.business_day_close_events(business_day,id desc);
alter table public.business_day_close_events enable row level security;
revoke all on public.business_day_close_events from public, anon, authenticated;

create function public.require_open_business_day(day_to_check date) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock_shared(hashtextextended('business-day:' || day_to_check::text,0));
  if (select e.event from public.business_day_close_events e where e.business_day=day_to_check order by e.id desc limit 1) = 'closed' then
    raise exception 'The business day % is closed. Ask an administrator to reopen it.', day_to_check;
  end if;
end;
$$;

create function public.guard_sale_business_day() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform public.require_open_business_day(new.sale_date);
    return new;
  elsif tg_op = 'DELETE' then
    perform public.require_open_business_day(old.sale_date);
    return old;
  end if;
  perform public.require_open_business_day(least(old.sale_date,new.sale_date));
  if old.sale_date is distinct from new.sale_date then
    perform public.require_open_business_day(greatest(old.sale_date,new.sale_date));
  end if;
  return new;
end;
$$;
create trigger guard_sale_business_day before insert or update or delete on public.sales
for each row execute function public.guard_sale_business_day();

create function public.guard_business_day_entry() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.require_open_business_day(new.business_day);
  return new;
end;
$$;
create trigger guard_cash_reconciliation_day before insert on public.cash_reconciliations
for each row execute function public.guard_business_day_entry();
create trigger guard_inventory_count_day before insert or update of status on public.inventory_counts
for each row execute function public.guard_business_day_entry();

create function public.business_day_status_snapshot(day_to_check date) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'sales_total',(select coalesce(sum(s.amount),0) from public.sales s where s.sale_date=day_to_check and not s.voided),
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

create function public.business_day_close_report(day_to_check date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  last_event public.business_day_close_events%rowtype;
  day_summary jsonb;
begin
  perform public.require_inventory_control('day_close');
  if day_to_check is null or not isfinite(day_to_check) then raise exception 'Choose an Ibadan business date.'; end if;
  select * into last_event from public.business_day_close_events where business_day=day_to_check order by id desc limit 1;
  day_summary := case when last_event.event='closed' then last_event.summary else public.business_day_status_snapshot(day_to_check) end;
  return jsonb_build_object('status',case when last_event.event='closed' then 'closed' else 'open' end,
    'summary',day_summary,
    'events',(select coalesce(jsonb_agg(to_jsonb(history) order by history.id desc),'[]'::jsonb) from (
      select e.id,e.event,e.note,e.recorded_at,p.name as actor from public.business_day_close_events e
      join public.staff_profiles p on p.id=e.actor where e.business_day=day_to_check order by e.id desc limit 20
    ) history));
end;
$$;

create function public.set_business_day_close(day_to_check date, decision text, reason text default '')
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
      (day_summary->>'pending_counts')::int > 0 or (day_summary->>'open_orders')::int > 0
      or (day_summary->>'unresolved_bills')::int > 0
      or (day_summary#>>'{cash,variance}')::numeric is distinct from 0
      or (day_summary#>>'{cash,cash_sales}')::numeric is distinct from coalesce((day_summary#>>'{payments,Cash}')::numeric,0)
    ) then raise exception 'Add a close note for missing or changed cash reconciliation, cash variance, or pending work.'; end if;
  end if;
  insert into public.business_day_close_events(business_day,event,note,summary,actor)
  values(day_to_check,decision,explanation,day_summary,auth.uid());
end;
$$;

create table public.operating_expenses (
  id uuid primary key,
  business_day date not null,
  category text not null check (category in ('Rent','Utilities','Fuel','Maintenance','Cleaning','Supplies','Other')),
  amount numeric(12,2) not null check (amount>0),
  payment text not null check (payment in ('Cash','Transfer','POS','Other')),
  description text not null check (length(description) between 1 and 300),
  recorded_by uuid not null references public.staff_profiles(id),
  recorded_at timestamptz not null default clock_timestamp(),
  voided_by uuid references public.staff_profiles(id),
  voided_at timestamptz,
  void_reason text
);
create index operating_expenses_day on public.operating_expenses(business_day);
alter table public.operating_expenses enable row level security;
revoke all on public.operating_expenses from public, anon, authenticated;
create trigger guard_operating_expense_day before insert or update on public.operating_expenses
for each row execute function public.guard_business_day_entry();

create function public.record_operating_expense(expense_key uuid, expense_day date, expense_category text,
  expense_amount numeric, payment_method text, expense_description text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare previous public.operating_expenses%rowtype;
begin
  perform public.require_inventory_control('operating_expenses');
  if expense_key is null or expense_day is null or not isfinite(expense_day) or expense_day>(now() at time zone 'Africa/Lagos')::date
    or expense_amount is null or expense_amount<=0 or expense_amount>9999999999.99 or expense_amount<>round(expense_amount,2)
    or length(trim(coalesce(expense_description,''))) not between 1 and 300
    or expense_category is null or expense_category not in ('Rent','Utilities','Fuel','Maintenance','Cleaning','Supplies','Other')
    or payment_method is null or payment_method not in ('Cash','Transfer','POS','Other') then
    raise exception 'Enter a valid expense date, category, amount, payment method and description.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('expense:' || expense_key::text,0));
  select * into previous from public.operating_expenses where id=expense_key;
  if found then
    if previous.recorded_by=auth.uid() and previous.business_day=expense_day and previous.category=expense_category
      and previous.amount=expense_amount and previous.payment=payment_method and previous.description=trim(expense_description)
      then return expense_key; end if;
    raise exception 'This submission already recorded a different expense.';
  end if;
  insert into public.operating_expenses(id,business_day,category,amount,payment,description,recorded_by)
  values(expense_key,expense_day,expense_category,expense_amount,payment_method,trim(expense_description),auth.uid());
  return expense_key;
end;
$$;

create function public.void_operating_expense(expense_key uuid, reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare expense public.operating_expenses%rowtype;
begin
  perform public.require_inventory_control('operating_expenses');
  if length(trim(coalesce(reason,''))) not between 1 and 300 then raise exception 'Enter a reason for voiding the expense.'; end if;
  select * into expense from public.operating_expenses where id=expense_key for update;
  if not found then raise exception 'Expense not found.'; end if;
  if expense.voided_at is not null then return; end if;
  update public.operating_expenses set voided_by=auth.uid(),voided_at=clock_timestamp(),void_reason=trim(reason)
  where id=expense_key;
end;
$$;

create function public.operating_expenses_report(start_day date,end_day date) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('operating_expenses',start_day,end_day);
  return (select jsonb_build_object('total',coalesce(sum(e.amount) filter (where e.voided_at is null),0),
    'entries',coalesce(jsonb_agg(to_jsonb(e) order by e.business_day desc,e.recorded_at desc),'[]'::jsonb))
    from (select o.id,o.business_day,o.category,o.amount,o.payment,o.description,o.voided_at,o.void_reason,o.recorded_at,
      actor.name as recorded_by, reviewer.name as voided_by,
      coalesce((select event='closed' from public.business_day_close_events c
        where c.business_day=o.business_day order by c.id desc limit 1),false) as day_closed
      from public.operating_expenses o join public.staff_profiles actor on actor.id=o.recorded_by
      left join public.staff_profiles reviewer on reviewer.id=o.voided_by
      where o.business_day between start_day and end_day) e);
end;
$$;

alter table public.inventory_invoices add column due_date date;
alter table public.inventory_purchases add column cost_effective_at timestamptz;
update public.inventory_purchases set cost_effective_at=recorded_at;
alter table public.inventory_purchases
  alter column cost_effective_at set not null,
  alter column cost_effective_at set default clock_timestamp();
create index inventory_purchases_invoice on public.inventory_purchases(invoice_id);
create table public.supplier_payments (
  id uuid primary key,
  invoice_id uuid not null references public.inventory_invoices(id),
  business_day date not null,
  amount numeric(12,2) not null check (amount>0),
  payment text not null check (payment in ('Cash','Transfer','POS','Other')),
  reference text not null check (length(reference)<=120),
  recorded_by uuid not null references public.staff_profiles(id),
  recorded_at timestamptz not null default clock_timestamp()
);
create index supplier_payments_invoice on public.supplier_payments(invoice_id);
alter table public.supplier_payments enable row level security;
revoke all on public.supplier_payments from public, anon, authenticated;
create trigger guard_supplier_payment_day before insert on public.supplier_payments
for each row execute function public.guard_business_day_entry();

create table public.inventory_invoice_reversals (
  invoice_id uuid primary key references public.inventory_invoices(id),
  business_day date not null,
  reason text not null check (length(reason) between 1 and 300),
  reversed_by uuid not null references public.staff_profiles(id),
  reversed_at timestamptz not null default clock_timestamp()
);
create index inventory_invoice_reversals_day on public.inventory_invoice_reversals(business_day);
alter table public.inventory_invoice_reversals enable row level security;
revoke all on public.inventory_invoice_reversals from public, anon, authenticated;
create trigger guard_purchase_reversal_day before insert on public.inventory_invoice_reversals
for each row execute function public.guard_business_day_entry();

create function public.guard_purchase_receipt_day() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.require_open_business_day((new.recorded_at at time zone 'Africa/Lagos')::date);
  return new;
end;
$$;
create trigger guard_invoice_receipt_day before insert on public.inventory_invoices
for each row execute function public.guard_purchase_receipt_day();
create trigger guard_purchase_receipt_day before insert on public.inventory_purchases
for each row execute function public.guard_purchase_receipt_day();

create function public.supplier_invoice_total(invoice_key uuid) returns numeric
language sql stable set search_path = '' as $$
  select coalesce(sum(round(p.quantity*p.unit_cost,2)),0)
  from public.inventory_purchases p where p.invoice_id=invoice_key
$$;

create function public.set_supplier_invoice_due_date(invoice_key uuid, due_on date) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('supplier_balances');
  if due_on is not null and not isfinite(due_on) then raise exception 'Choose a valid due date.'; end if;
  perform 1 from public.inventory_invoices where id=invoice_key for update;
  if not found then raise exception 'Supplier invoice not found.'; end if;
  if exists (select 1 from public.inventory_invoice_reversals where invoice_id=invoice_key) then
    raise exception 'This supplier invoice has been reversed.';
  end if;
  update public.inventory_invoices set due_date=due_on where id=invoice_key;
end;
$$;

create function public.record_supplier_payment(payment_key uuid, invoice_key uuid, payment_day date,
  paid_amount numeric, payment_method text, payment_reference text default '') returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  previous public.supplier_payments%rowtype;
  outstanding numeric;
begin
  perform public.require_inventory_control('supplier_balances');
  if payment_key is null or payment_day is null or not isfinite(payment_day) or payment_day>(now() at time zone 'Africa/Lagos')::date
    or paid_amount is null or paid_amount<=0 or paid_amount>9999999999.99 or paid_amount<>round(paid_amount,2)
    or payment_method is null or payment_method not in ('Cash','Transfer','POS','Other')
    or length(trim(coalesce(payment_reference,'')))>120 then raise exception 'Enter a valid payment date, amount and method.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('supplier-payment:' || payment_key::text,0));
  select * into previous from public.supplier_payments where id=payment_key;
  if found then
    if previous.recorded_by=auth.uid() and previous.invoice_id=invoice_key and previous.business_day=payment_day
      and previous.amount=paid_amount and previous.payment=payment_method and previous.reference=trim(coalesce(payment_reference,''))
      then return payment_key; end if;
    raise exception 'This submission already saved a different supplier payment.';
  end if;
  perform public.require_open_business_day(payment_day);
  perform 1 from public.inventory_invoices where id=invoice_key for update;
  if not found then raise exception 'Supplier invoice not found.'; end if;
  if exists (select 1 from public.inventory_invoice_reversals where invoice_id=invoice_key) then
    raise exception 'This supplier invoice has been reversed.';
  end if;
  outstanding := public.supplier_invoice_total(invoice_key) -
    (select coalesce(sum(p.amount),0) from public.supplier_payments p where p.invoice_id=invoice_key);
  if paid_amount>outstanding then raise exception 'The payment exceeds the outstanding invoice balance.'; end if;
  insert into public.supplier_payments(id,invoice_id,business_day,amount,payment,reference,recorded_by)
  values(payment_key,invoice_key,payment_day,paid_amount,payment_method,trim(coalesce(payment_reference,'')),auth.uid());
  return payment_key;
end;
$$;

create function public.supplier_balances_report() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('supplier_balances');
  return (with invoices as (
    select i.id,i.supplier,i.reference,i.recorded_at,i.due_date,r.reversed_at,
      public.supplier_invoice_total(i.id) as total, p.paid,p.payments
    from public.inventory_invoices i
    left join public.inventory_invoice_reversals r on r.invoice_id=i.id
    cross join lateral (
      select coalesce(sum(s.amount),0) as paid,coalesce(jsonb_agg(jsonb_build_object('day',s.business_day,
        'amount',s.amount,'payment',s.payment,'reference',s.reference) order by s.business_day desc,s.recorded_at desc),'[]'::jsonb) as payments
      from public.supplier_payments s where s.invoice_id=i.id
    ) p
  ), balances as (
    select i.*,case when i.reversed_at is not null then 0 else i.total-i.paid end as balance,
      case when i.reversed_at is not null then 'Reversed' when i.paid=i.total then 'Paid'
        when i.paid>0 then 'Partly paid' else 'Unpaid' end as status
    from invoices i
  )
  select jsonb_build_object('outstanding',coalesce(sum(b.balance),0),
    'invoices',coalesce(jsonb_agg(to_jsonb(b) order by (b.balance>0) desc,b.due_date nulls last,b.recorded_at desc),'[]'::jsonb))
  from balances b);
end;
$$;

create function public.purchase_corrections_report() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_inventory_control('purchase_corrections');
  return (select coalesce(jsonb_agg(to_jsonb(i) order by i.recorded_at desc),'[]'::jsonb) from (
    select n.id,n.supplier,n.reference,n.recorded_at,r.reason,r.reversed_at,p.name as reversed_by,
      exists(select 1 from public.supplier_payments s where s.invoice_id=n.id) as has_payments,
      (select jsonb_agg(jsonb_build_object('item',l.item_name,'unit',l.stock_unit,'quantity',l.quantity)
        order by l.movement_id) from public.inventory_purchases l where l.invoice_id=n.id) as items
    from public.inventory_invoices n left join public.inventory_invoice_reversals r on r.invoice_id=n.id
    left join public.staff_profiles p on p.id=r.reversed_by
  ) i);
end;
$$;

alter table public.inventory_cost_history alter column new_cost drop not null;
alter table public.inventory_cost_history drop constraint inventory_cost_history_source_check,
  add constraint inventory_cost_history_source_check check (source in ('Stock cost edit','Supplier purchase','Purchase reversal'));

-- Retain the last eligible purchase or manual edit when a purchase is corrected.
create or replace function public.resolve_inventory_unit_cost(product_id bigint, product_unit text)
returns numeric language sql stable set search_path = '' as $$
  select coalesce(
    (select c.unit_cost from public.inventory_unit_costs c where c.item_id=product_id and c.stock_unit=product_unit),
    (select basis.cost from (
      (select case when p.stock_unit=product_unit then p.unit_cost end as cost,p.cost_effective_at as changed_at,1 as source_order
       from public.inventory_purchases p left join public.inventory_invoice_reversals r on r.invoice_id=p.invoice_id
       where p.item_id=product_id and r.invoice_id is null order by p.movement_id desc limit 1)
      union all
      (select case when h.stock_unit=product_unit then h.new_cost end,h.changed_at,2
       from public.inventory_cost_history h where h.item_id=product_id and h.source='Stock cost edit'
       order by h.id desc limit 1)
    ) basis order by basis.changed_at desc,basis.source_order desc limit 1)
  )
$$;

create function public.reverse_inventory_invoice(invoice_key uuid, correction_reason text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'Africa/Lagos')::date;
  line record;
  product public.inventory%rowtype;
  affected jsonb := '[]'::jsonb;
  old_cost numeric;
  new_cost numeric;
begin
  perform public.require_inventory_control('purchase_corrections');
  if length(trim(coalesce(correction_reason,''))) not between 1 and 300 then raise exception 'Enter a correction reason.'; end if;
  perform public.require_open_business_day(today);
  perform 1 from public.inventory_invoices where id=invoice_key for update;
  if not found then raise exception 'Supplier invoice not found.'; end if;
  if exists (select 1 from public.inventory_invoice_reversals where invoice_id=invoice_key) then return; end if;
  if exists (select 1 from public.supplier_payments where invoice_id=invoice_key) then
    raise exception 'This invoice has recorded payments. A supplier credit or refund must be handled separately.';
  end if;
  for line in select p.item_id,p.stock_unit,sum(p.quantity) as quantity
    from public.inventory_purchases p where p.invoice_id=invoice_key
    group by p.item_id,p.stock_unit order by p.item_id
  loop
    select * into product from public.inventory where id=line.item_id and archived_at is null for update;
    if not found or product.unit is distinct from line.stock_unit or product.quantity<line.quantity then
      raise exception 'Reversal requires active stock with at least the full invoice quantity in its original unit.';
    end if;
    old_cost := public.resolve_inventory_unit_cost(product.id,product.unit);
    affected := affected || jsonb_build_array(jsonb_build_object('item_id',product.id,'old_cost',old_cost));
    update public.inventory set quantity=quantity-line.quantity where id=line.item_id returning * into product;
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(product.id,-line.quantity,product.quantity,'Purchase reversal ' || left(invoice_key::text,8) || ' · ' ||
      left(trim(correction_reason),150),auth.uid());
  end loop;
  if jsonb_array_length(affected)=0 then raise exception 'This invoice has no stock lines to reverse.'; end if;
  insert into public.inventory_invoice_reversals(invoice_id,business_day,reason,reversed_by)
  values(invoice_key,today,trim(correction_reason),auth.uid());
  for line in select * from jsonb_to_recordset(affected) row_cost(item_id bigint,old_cost numeric)
  loop
    select * into product from public.inventory where id=line.item_id;
    new_cost := public.resolve_inventory_unit_cost(product.id,product.unit);
    if line.old_cost is distinct from new_cost then
      insert into public.inventory_cost_history(item_id,item_name,stock_unit,old_cost,new_cost,source,changed_by)
      values(product.id,product.name,product.unit,line.old_cost,new_cost,'Purchase reversal',auth.uid());
    end if;
  end loop;
end;
$$;

create or replace function public.inventory_purchases_report(start_day date,end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('inventory_purchases',start_day,end_day);
  return (with entries as (
    select p.movement_id,p.item_name,p.stock_unit,p.supplier,p.reference,p.quantity,p.unit_cost,p.recorded_at,p.invoice_id,
      round(p.quantity*p.unit_cost,2) as total
    from public.inventory_purchases p
    where p.recorded_at >= (start_day::timestamp at time zone 'Africa/Lagos')
      and p.recorded_at < ((end_day+1)::timestamp at time zone 'Africa/Lagos')
  ), invoices as (
    select e.invoice_id,e.supplier,e.reference,min(e.recorded_at) as recorded_at,count(*) as items,sum(e.total) as total
    from entries e where e.invoice_id is not null group by e.invoice_id,e.supplier,e.reference
  ), corrections as (
    select n.supplier,n.reference,r.business_day,r.reason,public.supplier_invoice_total(r.invoice_id) as total
    from public.inventory_invoice_reversals r join public.inventory_invoices n on n.id=r.invoice_id
    where r.business_day between start_day and end_day
  )
  select jsonb_build_object('total',coalesce(sum(e.total),0),
    'correction_total',(select coalesce(sum(c.total),0) from corrections c),
    'corrections',(select coalesce(jsonb_agg(to_jsonb(c) order by c.business_day desc),'[]'::jsonb) from corrections c),
    'entries',coalesce(jsonb_agg(to_jsonb(e) order by e.recorded_at desc,e.movement_id desc),'[]'::jsonb),
    'invoices',(select coalesce(jsonb_agg(to_jsonb(i) order by i.recorded_at desc,i.invoice_id),'[]'::jsonb) from invoices i))
  from entries e);
end;
$$;

revoke all on function public.require_open_business_day(date), public.guard_sale_business_day(), public.guard_business_day_entry(),
  public.guard_purchase_receipt_day(), public.business_day_status_snapshot(date), public.business_day_close_report(date),
  public.set_business_day_close(date,text,text), public.record_operating_expense(uuid,date,text,numeric,text,text),
  public.void_operating_expense(uuid,text), public.operating_expenses_report(date,date), public.supplier_invoice_total(uuid),
  public.set_supplier_invoice_due_date(uuid,date), public.record_supplier_payment(uuid,uuid,date,numeric,text,text),
  public.supplier_balances_report(), public.purchase_corrections_report(), public.reverse_inventory_invoice(uuid,text)
  from public, anon, authenticated;
grant execute on function public.business_day_close_report(date), public.set_business_day_close(date,text,text),
  public.record_operating_expense(uuid,date,text,numeric,text,text), public.void_operating_expense(uuid,text),
  public.operating_expenses_report(date,date), public.set_supplier_invoice_due_date(uuid,date),
  public.record_supplier_payment(uuid,uuid,date,numeric,text,text), public.supplier_balances_report(),
  public.purchase_corrections_report(), public.reverse_inventory_invoice(uuid,text) to authenticated;

commit;
