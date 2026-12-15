begin;

create function public.list_my_completed_customer_orders()
returns table(id uuid, sale_number bigint, booking_number bigint, cashier_name text,
  created_at timestamptz, amount numeric, voided boolean, items jsonb)
language sql stable security definer set search_path = '' as $$
  select s.id, s.sale_number, d.booking_number, cashier.name, s.created_at, s.amount, s.voided,
    coalesce((
      select jsonb_agg(jsonb_build_object('name', i.item_name, 'quantity', i.quantity)
        order by i.item_name, i.menu_item_id)
      from public.sale_items i
      where i.sale_id = s.id
    ), '[]'::jsonb)
  from public.sales s
  join public.waitresses w on w.id = s.waitress_id
  left join public.staff_profiles cashier on cashier.id = s.recorded_by
  left join public.pending_sales d on d.sale_id = s.id and d.booked_role = 'server'
  where public.staff_role_for('sales') = 'server' and w.staff_id = auth.uid()
  order by s.created_at desc, s.id desc
  limit 50
$$;

revoke all on function public.list_my_completed_customer_orders() from public, anon, authenticated;
grant execute on function public.list_my_completed_customer_orders() to authenticated;

commit;
