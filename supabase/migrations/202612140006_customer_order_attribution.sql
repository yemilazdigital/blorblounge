begin;

alter table public.pending_sales add column booked_by_name text;

update public.pending_sales pending set booked_by_name = profile.name
from public.staff_profiles profile where profile.id = pending.booked_by;

alter table public.pending_sales alter column booked_by_name set not null;

create function public.preserve_pending_sale_booker() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    select name into new.booked_by_name from public.staff_profiles where id = new.booked_by;
  else
    new.booked_by := old.booked_by;
    new.booked_by_name := old.booked_by_name;
    new.booked_role := old.booked_role;
    if old.booked_role = 'server' then
      new.waitress_id := old.waitress_id;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.preserve_pending_sale_booker() from public,anon,authenticated;
create trigger preserve_pending_sale_booker before insert or update on public.pending_sales
for each row execute function public.preserve_pending_sale_booker();

drop function public.list_pending_sales();
create function public.list_pending_sales()
returns table(id uuid,booking_number bigint,cashier_name text,server_name text,waitress_id bigint,
  sale_date date,notes text,items jsonb,amount numeric,version integer,created_at timestamptz,
  updated_at timestamptz,booked_by_name text,booked_role text)
language sql stable security definer set search_path = '' as $$
  select d.id,d.booking_number,c.name,w.name,d.waitress_id,d.sale_date,d.notes,d.items,d.amount,
    d.version,d.created_at,d.updated_at,d.booked_by_name,d.booked_role
  from public.pending_sales d
  join public.staff_profiles c on c.id = d.cashier_id
  join public.waitresses w on w.id = d.waitress_id
  where d.status = 'pending' and (
    (public.staff_role_for('sales') = 'cashier' and d.cashier_id = auth.uid())
    or (public.staff_role_for('sales') = 'server' and d.booked_role = 'server' and d.booked_by = auth.uid())
  )
  order by d.updated_at desc,d.booking_number desc
$$;

revoke all on function public.list_pending_sales() from public,anon,authenticated;
grant execute on function public.list_pending_sales() to authenticated;

commit;
