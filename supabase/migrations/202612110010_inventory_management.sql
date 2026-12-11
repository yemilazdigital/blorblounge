begin;

alter table public.inventory
  add column archived_at timestamptz,
  add column photo_path text check (photo_path ~ '^[0-9a-f-]{36}\.webp$');

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('inventory-media','inventory-media',false,400000,array['image/webp']);

create policy inventory_photo_read on storage.objects for select to authenticated
  using (bucket_id = 'inventory-media' and public.staff_role() in ('admin','manager'));
create policy inventory_photo_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'inventory-media' and public.staff_role() in ('admin','manager')
    and name ~ '^[0-9a-f-]{36}\.webp$');
create policy inventory_photo_cleanup on storage.objects for delete to authenticated
  using (bucket_id = 'inventory-media' and public.staff_role() in ('admin','manager')
    and not exists (select 1 from public.inventory i where i.photo_path = objects.name));

create function public.save_inventory_item(item bigint, item_name text, item_unit text,
  image_path text default null, remove_photo boolean default false)
returns void language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory%rowtype;
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  if image_path is not null and not exists (
    select 1 from storage.objects where bucket_id = 'inventory-media' and name = image_path
  ) then raise exception 'Upload an inventory photo before saving.'; end if;

  if item is null then
    insert into public.inventory(name,unit,photo_path) values(trim(item_name),trim(item_unit),image_path);
    return;
  end if;
  select * into previous from public.inventory where id = item and archived_at is null for update;
  if not found then raise exception 'Choose an active inventory item.'; end if;
  if trim(item_unit) <> previous.unit and (previous.quantity <> 0
      or exists (select 1 from public.menu_stock_links where inventory_id = item)
      or exists (select 1 from public.stock_movements where item_id = item)) then
    raise exception 'The stock unit is already in use. Create a new item if you need a different unit.';
  end if;
  update public.inventory set name = trim(item_name), unit = trim(item_unit),
    photo_path = case when image_path is not null then image_path
      when remove_photo then null else previous.photo_path end
  where id = item;
end;
$$;

create function public.remove_inventory_item(item bigint, restore boolean default false)
returns text language plpgsql security definer set search_path = '' as $$
declare
  previous public.inventory%rowtype;
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  select * into previous from public.inventory where id = item for update;
  if not found then raise exception 'Inventory item not found.'; end if;
  if restore then
    update public.inventory set archived_at = null where id = item and archived_at is not null;
    return 'restored';
  end if;
  if previous.archived_at is not null then return 'archived'; end if;
  if exists (select 1 from public.menu_stock_links where inventory_id = item) then
    raise exception 'Update or remove this item’s menu stock links before deleting it.';
  end if;
  if previous.quantity <> 0
      or exists (select 1 from public.stock_movements where item_id = item)
      or exists (select 1 from public.sale_items where inventory_id = item) then
    update public.inventory set archived_at = now() where id = item;
    return 'archived';
  end if;
  insert into public.audit_log(actor,action,entity,record_id,before_record)
  values(auth.uid(),'DELETE','inventory',item::text,to_jsonb(previous));
  delete from public.inventory where id = item;
  return 'deleted';
end;
$$;

create function public.require_active_inventory_link() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.inventory where id = new.inventory_id and archived_at is null for share;
  if not found then raise exception 'Choose an active inventory item.'; end if;
  return new;
end;
$$;
create trigger require_active_inventory_link before insert or update on public.menu_stock_links
for each row execute function public.require_active_inventory_link();

create or replace function public.adjust_stock(item bigint, change numeric, note text) returns void
language plpgsql security definer set search_path = '' as $$
declare new_balance numeric(12,3);
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  update public.inventory set quantity = quantity + round(change,3)
    where id = item and archived_at is null and quantity + round(change,3) >= 0 returning quantity into new_balance;
  if not found then raise exception 'Choose an active item with enough stock for the adjustment.'; end if;
  insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values (item,round(change,3),new_balance,trim(note),auth.uid());
end;
$$;

revoke all on function public.save_inventory_item(bigint,text,text,text,boolean),
  public.remove_inventory_item(bigint,boolean), public.require_active_inventory_link() from public, anon, authenticated;
grant execute on function public.save_inventory_item(bigint,text,text,text,boolean),
  public.remove_inventory_item(bigint,boolean) to authenticated;

commit;
