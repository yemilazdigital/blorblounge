begin;

alter table public.inventory
  add column reorder_level numeric(12,3) check (reorder_level > 0),
  add column needs_restock boolean generated always as (
    quantity = 0 or (reorder_level is not null and quantity <= reorder_level)
  ) stored;

create index inventory_needs_restock on public.inventory(id) where needs_restock;

create function public.set_stock_reorder_level(item bigint, level numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id = auth.uid() and status = 'active'
    and role in ('admin','manager') for share;
  if not found then raise exception 'Manager access required.'; end if;
  if level is not null and (level <= 0 or level > 999999999.999 or level <> round(level,3)) then
    raise exception 'Enter a positive threshold with up to three decimal places, or leave it blank.';
  end if;
  update public.inventory set reorder_level = level where id = item;
  if not found then raise exception 'Choose an existing stock item.'; end if;
end;
$$;

revoke all on function public.set_stock_reorder_level(bigint,numeric) from public, anon, authenticated;
grant execute on function public.set_stock_reorder_level(bigint,numeric) to authenticated;

commit;
