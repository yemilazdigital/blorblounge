begin;

alter table public.sale_receipt_issues
  add column print_count integer not null default 1 check (print_count >= 1);

create or replace function public.issue_sale_receipt(target_sale uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_role text;
  token uuid;
  print_number integer;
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

  -- The conflict update locks the existing receipt and preserves its public token.
  insert into public.sale_receipt_issues as issue(sale_id,issued_by)
  values(target_sale,actor)
  on conflict (sale_id) do update set print_count = issue.print_count + 1
  returning issue.public_token,issue.print_count into token,print_number;

  return jsonb_build_object('original',print_number = 1,'print_number',print_number,'token',token);
end;
$$;

commit;
