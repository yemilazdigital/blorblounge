begin;

alter table public.menu_items add column selling_unit text not null default 'each'
  check (selling_unit in ('each','plate','bottle','can','serving','platter'));
alter table public.menu_items add column is_extra boolean not null default false;
grant update (selling_unit,is_extra) on public.menu_items to authenticated;

alter table public.inventory_purchases alter column unit_cost type numeric(22,12);
alter table public.inventory_cost_snapshots alter column unit_cost type numeric(22,12);
alter table public.inventory_cost_history
  alter column old_cost type numeric(22,12),
  alter column new_cost type numeric(22,12);

create or replace function public.stock_item_menu_key(label text, unit_label text) returns text
language sql immutable strict set search_path = '' as $$
  select case
    when lower(trim(unit_label)) in ('portion','portions') then
      regexp_replace(public.stock_item_match_key(label), ' portions?$', '')
    when lower(trim(unit_label)) in (
      'bottle','bottles','can','cans','pack','packs','packet','packets',
      'plate','plates','piece','pieces','pc','pcs','unit','units','item','items',
      'serving','servings','each','crate','crates','carton','cartons','case','cases'
    ) then public.stock_item_match_key(label)
  end
$$;

create or replace function public.record_inventory_purchase(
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
    or cost_per_unit <> round(cost_per_unit,12)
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

create or replace function public.record_inventory_invoice(invoice_key uuid, supplier_name text, invoice_reference text, invoice_lines jsonb)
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
  if exists (
    select 1 from jsonb_to_recordset(invoice_lines)
      as item(pack_kind text, quantity numeric, units_per_pack numeric, unit_cost numeric)
    where pack_kind is not null and (
      pack_kind not in ('Crates','Cartons','Cases','Packs')
      or quantity is null or quantity < 1 or quantity <> trunc(quantity)
      or units_per_pack is null or units_per_pack < 1 or units_per_pack > 999999999
      or units_per_pack <> trunc(units_per_pack)
      or unit_cost is null or unit_cost <= 0 or unit_cost <> round(unit_cost,2)
    )
  ) then raise exception 'Enter whole packages, whole units per package and a valid package price.'; end if;
  select jsonb_agg(jsonb_build_object(
    'stock_item',stock_item,
    'quantity',quantity * case when pack_kind is null then 1 else units_per_pack end,
    'unit_cost',case when pack_kind is null then unit_cost
      else round(unit_cost::numeric(32,18) / units_per_pack,12) end
  ) order by stock_item) into normalized
  from jsonb_to_recordset(invoice_lines)
    as item(stock_item bigint,quantity numeric,unit_cost numeric,pack_kind text,units_per_pack numeric);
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

create or replace function public.post_cashier_sale(
  sale_key uuid, server_id bigint, payment_method text, business_date date, sale_notes text, items jsonb
) returns void language plpgsql security definer set search_path = '' as $$
declare
  previous public.sales%rowtype;
  item_count integer;
  total numeric;
  matched integer;
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and public.staff_role_for('sales') = 'cashier' for share;
  if not found then raise exception 'Only a cashier can finalize a sale.'; end if;
  if sale_key is null or server_id is null or business_date is null or not isfinite(business_date)
      or business_date > (now() at time zone 'Africa/Lagos')::date
      or payment_method is null or payment_method not in ('Cash','Transfer','POS','Other')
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
    if previous.recorded_by = auth.uid() and previous.waitress_id = server_id and previous.payment = payment_method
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

  insert into public.sales(id,waitress_id,recorded_by,amount,payment,sale_date,notes)
  values(sale_key,server_id,auth.uid(),total,payment_method,business_date,coalesce(sale_notes,''));
  insert into public.sale_items(sale_id,menu_item_id,item_name,unit_price,quantity)
  select sale_key,m.id,m.name || case when m.selling_unit <> 'each' then ' (per ' || m.selling_unit || ')' else '' end,m.price,i.quantity
    from public.menu_items m join jsonb_to_recordset(items) as i(id bigint,quantity integer) on i.id = m.id;
end;
$$;

create function public.menu_stock_options()
returns table(id bigint, name text, unit text, quantity numeric, reorder_level numeric, unit_cost numeric, recipes jsonb, archived boolean)
language sql stable security definer set search_path = '' as $$
  select i.id,i.name,i.unit,i.quantity,i.reorder_level,
    case when public.staff_role_for('inventory_purchases') in ('admin','manager')
      then public.resolve_inventory_unit_cost(i.id,i.unit) end,
    coalesce((select jsonb_object_agg(l.menu_item_id,l.units_per_sale)
      from public.menu_stock_links l where l.inventory_id=i.id), '{}'::jsonb),
    i.archived_at is not null
  from public.inventory i
  where public.staff_role_for('menu') in ('admin','manager')
  order by i.name,i.id
$$;

create function public.save_menu_serving(menu_id bigint, details jsonb, stock_id bigint,
  deduction numeric, stock_unit text, opening_quantity numeric, cost_price numeric,
  apply_threshold boolean, threshold numeric)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  item public.menu_items%rowtype := jsonb_populate_record(null::public.menu_items,details);
  saved_id bigint := menu_id;
  item_key text := public.stock_item_match_key(item.name);
begin
  if coalesce(public.staff_role_for('menu'),'') not in ('admin','manager') then
    raise exception 'Menu management access required.';
  end if;
  if menu_id is not null and coalesce(public.staff_role_for('menu'),'') <> 'admin' then
    raise exception 'Administrator access required to edit menu items.';
  end if;
  if item_key is null or item_key = '' or item.price is null or item.price < 0 then
    raise exception 'Enter a menu item name and valid price.';
  end if;
  if menu_id is null then
    perform pg_advisory_xact_lock(hashtextextended('menu-stock:' || item_key,0));
    if exists(select 1 from public.menu_items where public.stock_item_match_key(name)=item_key) then
      raise exception 'A menu item with this name already exists.';
    end if;
    if stock_id is null then
      if cost_price is null then
        perform public.create_menu_item_with_stock(item.category_id,item.name,item.description,item.price,item.available,
          stock_unit,opening_quantity,item.photo_path,item.ordering_paused,item.spice_level,item.allergen_notes);
      else
        perform public.create_menu_item_with_stock_cost(item.category_id,item.name,item.description,item.price,item.available,
          stock_unit,opening_quantity,item.photo_path,item.ordering_paused,item.spice_level,item.allergen_notes,cost_price);
      end if;
      select id into strict saved_id from public.menu_items where public.stock_item_match_key(name)=item_key;
    else
      insert into public.menu_items(category_id,name,description,price,available,photo_path,ordering_paused,spice_level,allergen_notes)
      values(item.category_id,trim(item.name),coalesce(item.description,''),item.price,item.available,item.photo_path,
        item.ordering_paused,item.spice_level,item.allergen_notes) returning id into saved_id;
      delete from public.menu_stock_links where menu_item_id=saved_id;
    end if;
  else
    update public.menu_items m set category_id=item.category_id,name=trim(item.name),description=item.description,
      price=item.price,available=item.available,photo_path=case when details ? 'photo_path' then item.photo_path else m.photo_path end,
      ordering_paused=item.ordering_paused,spice_level=item.spice_level,allergen_notes=item.allergen_notes
    where m.id=saved_id;
    if not found then raise exception 'Menu item no longer exists.'; end if;
  end if;

  update public.menu_items set selling_unit=coalesce(item.selling_unit,'each'),is_extra=coalesce(item.is_extra,false) where id=saved_id;
  if stock_id is not null then
    perform 1 from public.inventory i where i.id=stock_id and i.archived_at is null for share;
    if not found then raise exception 'Choose active stock.'; end if;
    if deduction is null or deduction <= 0 or deduction > 999999999.999 or deduction <> round(deduction,3) then
      raise exception 'Enter a positive deduction with up to three decimal places.';
    end if;
    insert into public.menu_stock_links(menu_item_id,inventory_id,units_per_sale)
    values(saved_id,stock_id,deduction)
    on conflict (menu_item_id,inventory_id) do update set units_per_sale=excluded.units_per_sale;
  end if;
  if apply_threshold then
    if stock_id is null then
      select l.inventory_id into strict stock_id from public.menu_stock_links l where l.menu_item_id=saved_id;
    end if;
    perform public.set_stock_reorder_level(stock_id,threshold);
  end if;
  return saved_id;
end;
$$;

create table public.kitchen_batches (
  id uuid primary key,
  stock_id bigint not null references public.inventory(id),
  plates integer not null check (plates > 0),
  recipe_id bigint references public.menu_items(id) on delete set null,
  note text not null,
  recorded_by uuid not null references public.staff_profiles(id),
  recorded_at timestamptz not null default now()
);
alter table public.kitchen_batches enable row level security;

create function public.record_kitchen_batch(batch_id uuid, output_stock bigint, plate_count integer,
  recipe_menu bigint, batch_note text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  ingredient record;
  expected record;
  batch_label text := trim(coalesce(batch_note,''));
begin
  perform public.require_inventory_control('stock');
  if batch_id is null or plate_count is null or plate_count not between 1 and 100000
      or length(batch_label) not between 1 and 120 then
    raise exception 'Enter the number of prepared plates and a batch reference.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('kitchen-batch:' || batch_id::text,0));
  select * into expected from public.kitchen_batches where id=batch_id;
  if found then
    if expected.recorded_by=auth.uid() and expected.stock_id=output_stock and expected.plates=plate_count
      and expected.recipe_id is not distinct from recipe_menu and expected.note=batch_label then return; end if;
    raise exception 'This submission already recorded a different kitchen batch.';
  end if;
  perform public.require_open_business_day((now() at time zone 'Africa/Lagos')::date);
  if recipe_menu is not null then
    perform 1 from public.menu_items where id=recipe_menu for share;
    if not found or not exists(select 1 from public.menu_stock_links where menu_item_id=recipe_menu)
      or exists(select 1 from public.menu_stock_links where menu_item_id=recipe_menu and inventory_id=output_stock) then
      raise exception 'Choose an ingredient recipe that uses different stock from the prepared plates.';
    end if;
  end if;
  perform i.id from public.inventory i
    where i.id=output_stock or i.id in (select inventory_id from public.menu_stock_links where menu_item_id=recipe_menu)
    order by i.id for update;
  if not exists(select 1 from public.inventory where id=output_stock and archived_at is null
      and lower(trim(unit)) in ('plate','plates','portion','portions','serving','servings')) then
    raise exception 'Choose active stock measured in plates, portions or servings.';
  end if;
  for ingredient in select inventory_id,units_per_sale from public.menu_stock_links
    where menu_item_id=recipe_menu order by inventory_id
  loop
    perform public.adjust_stock(ingredient.inventory_id,-ingredient.units_per_sale * plate_count,'Kitchen batch ' || batch_id::text || ': ' || batch_label);
  end loop;
  perform public.adjust_stock(output_stock,plate_count,'Kitchen batch ' || batch_id::text || ': ' || batch_label);
  insert into public.kitchen_batches(id,stock_id,plates,recipe_id,note,recorded_by)
  values(batch_id,output_stock,plate_count,recipe_menu,batch_label,auth.uid());
end;
$$;

revoke all on function public.menu_stock_options(),
  public.save_menu_serving(bigint,jsonb,bigint,numeric,text,numeric,numeric,boolean,numeric),
  public.record_kitchen_batch(uuid,bigint,integer,bigint,text) from public,anon,authenticated;
grant execute on function public.menu_stock_options(),
  public.save_menu_serving(bigint,jsonb,bigint,numeric,text,numeric,numeric,boolean,numeric),
  public.record_kitchen_batch(uuid,bigint,integer,bigint,text) to authenticated;

commit;
