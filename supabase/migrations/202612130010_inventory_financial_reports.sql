begin;

create function public.manager_permission_keys() returns text[]
language sql immutable set search_path = '' as $$
  select array['sales','reservations','orders','programme','gallery','team','roster','stock','reports',
    'audit','menu','accounts','attendance','shortfalls','inventory_purchases','daily_profit','stock_losses']::text[]
$$;
revoke all on function public.manager_permission_keys() from public, anon;
grant execute on function public.manager_permission_keys() to authenticated;

alter table public.staff_profiles drop constraint manager_access_revoked_valid;
alter table public.staff_profiles
  add constraint manager_access_revoked_valid check (manager_access_revoked <@ public.manager_permission_keys()),
  alter column manager_access_revoked set default array['inventory_purchases','daily_profit','stock_losses']::text[];
-- Apply the same default to existing profiles, including staff who may later become managers.
do $$
declare has_email_trigger boolean;
begin
  select exists (select 1 from pg_trigger
    where tgrelid = 'public.staff_profiles'::regclass and tgname = 'queue_staff_email' and tgenabled = 'O')
  into has_email_trigger;
  if has_email_trigger then alter table public.staff_profiles disable trigger queue_staff_email; end if;
  update public.staff_profiles
  set manager_access_revoked = manager_access_revoked || array['inventory_purchases','daily_profit','stock_losses']::text[];
  if has_email_trigger then alter table public.staff_profiles enable trigger queue_staff_email; end if;
end;
$$;

create or replace function public.set_manager_permissions(target uuid, permissions text[]) returns void
language plpgsql security definer set search_path = '' as $$
declare
  allowed text[] := public.manager_permission_keys();
  revoked text[];
begin
  perform 1 from public.staff_profiles where id in (auth.uid(),target) order by id for update;
  if public.staff_role() is distinct from 'admin' then raise exception 'Administrator access required.'; end if;
  if permissions is null or not permissions <@ allowed then raise exception 'Choose valid manager permissions.'; end if;
  select array(select key from unnest(allowed) as key where not (key = any(permissions))) into revoked;
  perform 1 from public.staff_profiles where id = target and role = 'manager' and status <> 'archived';
  if not found then raise exception 'Choose a current manager account.'; end if;
  update public.staff_profiles set manager_access_revoked = revoked
  where id = target and manager_access_revoked is distinct from revoked;
end;
$$;

create table public.inventory_purchases (
  movement_id bigint primary key references public.stock_movements(id),
  purchase_key uuid not null unique,
  item_id bigint not null references public.inventory(id),
  item_name text not null,
  stock_unit text not null,
  supplier text not null check (length(supplier) between 1 and 120),
  reference text not null check (length(reference) <= 120),
  quantity numeric(12,3) not null check (quantity > 0),
  unit_cost numeric(12,2) not null check (unit_cost > 0),
  recorded_at timestamptz not null default clock_timestamp(),
  recorded_by uuid not null references public.staff_profiles(id)
);
create index inventory_purchases_item on public.inventory_purchases (item_id,movement_id desc);
create index inventory_purchases_date on public.inventory_purchases (recorded_at);
alter table public.inventory_purchases enable row level security;
revoke all on public.inventory_purchases from public, anon, authenticated;

create table public.inventory_cost_snapshots (
  movement_id bigint primary key references public.stock_movements(id),
  sale_id uuid references public.sales(id),
  unit_cost numeric(12,2),
  item_name text not null,
  stock_unit text not null
);
create index inventory_cost_snapshots_sale on public.inventory_cost_snapshots (sale_id) where sale_id is not null;
alter table public.inventory_cost_snapshots enable row level security;
revoke all on public.inventory_cost_snapshots from public, anon, authenticated;

create function public.record_inventory_purchase(
  purchase_id uuid, stock_item bigint, purchased_quantity numeric, cost_per_unit numeric,
  supplier_name text, purchase_reference text default ''
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory_purchases%rowtype;
  product public.inventory%rowtype;
  movement bigint;
begin
  if coalesce(public.staff_role_for('inventory_purchases'),'') not in ('admin','manager')
    or coalesce(public.staff_role_for('stock'),'') not in ('admin','manager') then
    raise exception 'Inventory purchase and stock management access required.';
  end if;
  if purchase_id is null or purchased_quantity is null or purchased_quantity <= 0
    or purchased_quantity > 999999999.999 or purchased_quantity <> round(purchased_quantity,3)
    or cost_per_unit is null or cost_per_unit <= 0 or cost_per_unit > 9999999999.99
    or cost_per_unit <> round(cost_per_unit,2)
    or supplier_name is null or length(trim(supplier_name)) not between 1 and 120
    or length(trim(coalesce(purchase_reference,''))) > 120 then
    raise exception 'Enter a supplier, a valid quantity and the purchase cost per stock unit.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(purchase_id::text,0));
  select * into previous from public.inventory_purchases where purchase_key = purchase_id;
  if found then
    if previous.recorded_by = auth.uid() and previous.item_id = stock_item
      and previous.quantity = purchased_quantity and previous.unit_cost = cost_per_unit
      and previous.supplier = trim(supplier_name) and previous.reference = trim(coalesce(purchase_reference,'')) then
      return previous.movement_id;
    end if;
    raise exception 'This submission already saved a different purchase. Refresh and check the purchase report.';
  end if;

  update public.inventory set quantity = quantity + purchased_quantity
  where id = stock_item and archived_at is null
    and quantity + purchased_quantity <= 999999999.999 returning * into product;
  if not found then raise exception 'Choose an active stock item and a quantity within its stock limit.'; end if;

  insert into public.stock_movements (item_id,delta,balance,reason,actor)
  values (stock_item,purchased_quantity,product.quantity,'Inventory purchase',auth.uid())
  returning id into movement;
  insert into public.inventory_purchases (movement_id,purchase_key,item_id,item_name,stock_unit,supplier,
    reference,quantity,unit_cost,recorded_by)
  values (movement,purchase_id,stock_item,product.name,product.unit,trim(supplier_name),
    trim(coalesce(purchase_reference,'')),purchased_quantity,cost_per_unit,auth.uid());
  return movement;
end;
$$;

-- The sale or loss already holds the inventory row lock when this snapshot is taken.
create function public.snapshot_inventory_cost(movement bigint, product_id bigint, sale uuid default null)
returns void language sql volatile security definer set search_path = '' as $$
  insert into public.inventory_cost_snapshots (movement_id,sale_id,unit_cost,item_name,stock_unit)
  select movement,sale,case when purchase.stock_unit = stock.unit then purchase.unit_cost end,stock.name,stock.unit
  from public.inventory stock
  left join lateral (
    select p.stock_unit,p.unit_cost from public.inventory_purchases p
    where p.item_id = stock.id order by p.movement_id desc limit 1
  ) purchase on true
  where stock.id = product_id
$$;

create function public.snapshot_stock_loss_cost() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform public.snapshot_inventory_cost(new.id,new.item_id);
  return new;
end;
$$;
create trigger snapshot_stock_loss_cost after insert on public.stock_movements
for each row when (new.loss_key is not null) execute function public.snapshot_stock_loss_cost();

create or replace function public.deduct_sale_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  missing_name text;
  movement record;
  new_balance numeric;
  movement_id bigint;
begin
  select i.item_name into missing_name from inserted_sale_items i
  where not exists (select 1 from public.menu_stock_links l where l.menu_item_id = i.menu_item_id)
  order by i.menu_item_id limit 1;
  if found then
    raise exception 'No stock recipe for %. Ask a manager to link it in Inventory.', missing_name;
  end if;

  insert into public.sale_stock_components(sale_id,menu_item_id,inventory_id,quantity)
  select i.sale_id,i.menu_item_id,l.inventory_id,l.units_per_sale * i.quantity
  from inserted_sale_items i join public.menu_stock_links l using (menu_item_id);
  for movement in
    select c.inventory_id,c.sale_id,sum(c.quantity) as quantity
    from public.sale_stock_components c
    join inserted_sale_items i using (sale_id,menu_item_id)
    group by c.inventory_id,c.sale_id order by c.inventory_id,c.sale_id
  loop
    update public.inventory set quantity = quantity - movement.quantity
    where id = movement.inventory_id and archived_at is null and quantity >= movement.quantity
    returning quantity into new_balance;
    if not found then
      raise exception 'Insufficient stock for %. No sale was saved.',
        (select name from public.inventory where id = movement.inventory_id);
    end if;
    insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values(movement.inventory_id,-movement.quantity,new_balance,'Sale ' || movement.sale_id,auth.uid())
    returning id into movement_id;
    perform public.snapshot_inventory_cost(movement_id,movement.inventory_id,movement.sale_id);
  end loop;
  return null;
end;
$$;

create function public.check_financial_report_access(permission text, start_day date, end_day date)
returns void language plpgsql stable set search_path = '' as $$
begin
  if coalesce(public.staff_role_for(permission),'') not in ('admin','manager') then
    raise exception 'Access to this report is required.';
  end if;
  if start_day is null or end_day is null or not isfinite(start_day) or not isfinite(end_day)
    or start_day > end_day or end_day - start_day > 365 then
    raise exception 'Choose a date range of up to 366 days.';
  end if;
end;
$$;

create function public.inventory_purchases_report(start_day date, end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('inventory_purchases',start_day,end_day);
  return (select jsonb_build_object('total',coalesce(sum(p.total),0),'entries',
    coalesce(jsonb_agg(to_jsonb(p) order by p.recorded_at desc,p.movement_id desc),'[]'::jsonb))
    from (
      select movement_id,item_name,stock_unit,supplier,reference,quantity,unit_cost,recorded_at,
        round(quantity * unit_cost,2) as total
      from public.inventory_purchases
      where recorded_at >= (start_day::timestamp at time zone 'Africa/Lagos')
        and recorded_at < ((end_day + 1)::timestamp at time zone 'Africa/Lagos')
    ) p);
end;
$$;

create function public.daily_profit_report(start_day date, end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('daily_profit',start_day,end_day);
  return (with daily as (
    select s.sale_date as day,sum(s.amount) as revenue,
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

create function public.stock_losses_report(start_day date, end_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.check_financial_report_access('stock_losses',start_day,end_day);
  return (select jsonb_build_object('known_cost',coalesce(sum(loss.cost),0),
    'missing_cost_count',count(*) filter (where loss.cost is null),
    'entries',coalesce(jsonb_agg(to_jsonb(loss) order by loss.created_at desc,loss.id desc),'[]'::jsonb))
    from (
      select m.id,coalesce(c.item_name,i.name) as item_name,coalesce(c.stock_unit,i.unit) as stock_unit,
        -m.delta as quantity,m.reason,m.created_at,round(-m.delta * c.unit_cost,2) as cost
      from public.stock_movements m join public.inventory i on i.id = m.item_id
      left join public.inventory_cost_snapshots c on c.movement_id = m.id
      where m.loss_key is not null and m.created_at >= (start_day::timestamp at time zone 'Africa/Lagos')
        and m.created_at < ((end_day + 1)::timestamp at time zone 'Africa/Lagos')
    ) loss);
end;
$$;

-- Keep the original shift summary for its callers but gate its loss details as well.
alter function public.shift_close_summary(date) rename to shift_close_summary_base;
revoke all on function public.shift_close_summary_base(date) from public, anon, authenticated;
create function public.shift_close_summary(business_day date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare summary jsonb := public.shift_close_summary_base(business_day);
begin
  if coalesce(public.staff_role_for('stock_losses'),'') not in ('admin','manager') then
    return summary - 'losses' - 'recent_losses';
  end if;
  return summary;
end;
$$;

revoke all on function public.snapshot_inventory_cost(bigint,bigint,uuid), public.snapshot_stock_loss_cost(),
  public.check_financial_report_access(text,date,date), public.record_inventory_purchase(uuid,bigint,numeric,numeric,text,text),
  public.inventory_purchases_report(date,date), public.daily_profit_report(date,date), public.stock_losses_report(date,date),
  public.shift_close_summary(date) from public, anon, authenticated;
grant execute on function public.record_inventory_purchase(uuid,bigint,numeric,numeric,text,text),
  public.inventory_purchases_report(date,date), public.daily_profit_report(date,date), public.stock_losses_report(date,date),
  public.shift_close_summary(date) to authenticated;

commit;
