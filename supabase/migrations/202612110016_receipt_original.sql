begin;

create table public.sale_receipt_issues (
  sale_id uuid primary key references public.sales(id) on delete cascade,
  public_token uuid not null unique default gen_random_uuid(),
  issued_by uuid not null references public.staff_profiles(id),
  issued_at timestamptz not null default now()
);

alter table public.sale_receipt_issues enable row level security;
revoke all on public.sale_receipt_issues from public, anon, authenticated;

create function public.issue_sale_receipt(target_sale uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_role text;
  token uuid;
  original boolean;
begin
  select p.role into actor_role from public.staff_profiles p
  where p.id = actor and p.status = 'active' for share;

  if not exists (
    select 1 from public.sales s where s.id = target_sale and (
      actor_role in ('admin','manager') or
      (actor_role in ('cashier','staff') and s.recorded_by = actor)
    )
  ) then
    raise exception 'This sale is unavailable to your account.';
  end if;

  -- The unique sale ID makes only one print request the original across devices.
  insert into public.sale_receipt_issues(sale_id,issued_by)
  values(target_sale,actor)
  on conflict (sale_id) do nothing returning public_token into token;

  original := found;
  if not original then
    select i.public_token into strict token from public.sale_receipt_issues i where i.sale_id = target_sale;
  end if;
  return jsonb_build_object('original',original,'token',token);
end;
$$;

create function public.read_customer_receipt(receipt_token uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'reference',upper(left(replace(s.id::text,'-',''),12)),
    'business_date',s.sale_date,
    'payment',s.payment,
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

revoke all on function public.issue_sale_receipt(uuid) from public, anon, authenticated;
grant execute on function public.issue_sale_receipt(uuid) to authenticated;
revoke all on function public.read_customer_receipt(uuid) from public, anon, authenticated;
grant execute on function public.read_customer_receipt(uuid) to anon, authenticated;

commit;
