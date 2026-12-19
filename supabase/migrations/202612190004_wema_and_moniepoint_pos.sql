begin;

-- Give the real machines their own identifiers. The original generic POS
-- identifiers remain available to historical sales, receipts and reconciliations.
alter table public.pos_terminals
  add column activated_on date not null default '-infinity'::date,
  add column retired_on date;

update public.pos_terminals
set retired_on=(now() at time zone 'Africa/Lagos')::date
where id in (1,2,3);

insert into public.pos_terminals(id,name,activated_on) values
  (4,'Wema POS 1',(now() at time zone 'Africa/Lagos')::date),
  (5,'Wema POS 2',(now() at time zone 'Africa/Lagos')::date),
  (6,'Moniepoint POS 1',(now() at time zone 'Africa/Lagos')::date),
  (7,'Moniepoint POS 2',(now() at time zone 'Africa/Lagos')::date),
  (8,'Moniepoint POS 3',(now() at time zone 'Africa/Lagos')::date);

alter table public.pos_terminals
  add constraint pos_terminal_dates check(retired_on is null or retired_on>=activated_on);

-- Include every machine usable on the selected business date, plus older
-- machines with recorded payments or reconciliation entries for that date.
create function public.pos_terminals_for_day(day_to_check date)
returns setof public.pos_terminals
language sql stable set search_path='' as $$
  select t.* from public.pos_terminals t
  where (t.activated_on<=day_to_check and (t.retired_on is null or day_to_check<t.retired_on))
    or exists(select 1 from public.day_payment_lines(day_to_check) p where p.terminal_id=t.id)
    or exists(select 1 from public.pos_reconciliations r where r.business_day=day_to_check
      and (r.actual ? t.id::text or r.expected ? t.id::text))
  order by t.id
$$;
revoke all on function public.pos_terminals_for_day(date) from public,anon,authenticated;


create or replace function public.get_checkout_settings() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('sales'),'') not in ('cashier','server','admin','manager') then
    raise exception 'Sales access required.';
  end if;
  return (select jsonb_build_object('mode',v.mode,'rate',v.rate,'version',v.version,'exempt_items',v.exempt_items,
    'terminals',(select jsonb_agg(to_jsonb(t) order by t.id) from public.pos_terminals t where t.retired_on is null))
    from public.checkout_vat_settings v where v.id);
end;
$$;

create or replace function public.sale_checkout_values(method text, checkout jsonb, lines jsonb, line_total numeric, discount_percent numeric)
returns jsonb language plpgsql volatile set search_path = '' as $$
declare
  settings public.checkout_vat_settings%rowtype;
  terminal public.pos_terminals%rowtype;
  terminal_key smallint := nullif(checkout->>'terminal_id','')::smallint;
  discount_amount numeric := 0;
  tenders jsonb := '[]'::jsonb;
  reference text := nullif(trim(checkout->>'reference'),'');
  taxable numeric;
  tax numeric := 0;
  net numeric;
  total numeric;
begin
  if method is null or method not in ('Cash','Transfer','POS','Other','Card','POS Transfer','Split') then
    raise exception 'Choose a payment method.';
  end if;
  if method='Split' then
    if terminal_key is not null or reference is not null then raise exception 'Enter payment details on each split payment.'; end if;
  elsif method in ('Card','POS Transfer') then
    select * into terminal from public.pos_terminals where id=terminal_key and retired_on is null for share;
    if not found then raise exception 'Select an active POS machine. Refresh Sales if the machine list has changed.'; end if;
  elsif terminal_key is not null or method='POS' then
    raise exception 'Choose Card or Transfer to POS before selecting a machine.';
  end if;
  if length(reference)>80 then raise exception 'Use a payment reference of up to 80 characters.'; end if;

  select * into strict settings from public.checkout_vat_settings where id for share;
  if checkout is not null and (checkout->>'vat_version')::integer is distinct from settings.version then
    raise exception 'VAT settings changed. Refresh Sales and confirm the amount before taking payment.';
  end if;
  if checkout is null and settings.mode<>'off' then
    raise exception 'Refresh Sales to confirm the VAT-inclusive amount before taking payment.';
  end if;
  if discount_percent is null or discount_percent<0 or discount_percent>=100 then raise exception 'Invalid discount.'; end if;
  discount_amount := round(line_total*discount_percent/100,2);
  line_total := line_total-discount_amount;
  if settings.mode<>'off' then
    select coalesce(sum(i.quantity*i.unit_price),0) into taxable
    from jsonb_to_recordset(lines) i(id bigint,quantity integer,unit_price numeric)
    where i.id<>all(settings.exempt_items);
    taxable := taxable-round(taxable*discount_percent/100,2);
    if settings.mode='inclusive' then tax := round(taxable*settings.rate/(100+settings.rate),2);
    else tax := round(taxable*settings.rate/100,2); end if;
  end if;
  net := line_total-case when settings.mode='inclusive' then tax else 0 end;
  total := net+tax;
  if total<=0 or total>9999999999.99 then raise exception 'Enter a sale total within the supported range.'; end if;
  if checkout is not null and (checkout->>'expected_total')::numeric is distinct from total then
    raise exception 'The amount due changed. Review the total before taking payment.';
  end if;
  if method='Split' then
    if jsonb_typeof(checkout->'payments') is distinct from 'array' or jsonb_array_length(checkout->'payments') not between 2 and 8 then
      raise exception 'Enter two to eight separate payments.';
    end if;
    if exists(select 1 from jsonb_to_recordset(checkout->'payments') p(method text,amount numeric,terminal_id smallint,reference text,guest text)
      where p.method is null or p.method not in ('Cash','Transfer','Other','Card','POS Transfer')
        or p.amount is null or p.amount<=0 or p.amount<>round(p.amount,2)
        or length(coalesce(p.reference,''))>80 or length(coalesce(p.guest,''))>60
        or (p.method in ('Card','POS Transfer') and not exists(select 1 from public.pos_terminals t where t.id=p.terminal_id and t.retired_on is null))
        or (p.method not in ('Card','POS Transfer') and p.terminal_id is not null))
      or (select sum(p.amount) from jsonb_to_recordset(checkout->'payments') p(amount numeric)) is distinct from total
    then raise exception 'Check each payment method, active POS machine and amount. The payments must equal the amount due.'; end if;
    select jsonb_agg(jsonb_build_object('method',p.method,'amount',p.amount,'terminal_id',p.terminal_id,
      'terminal_name',t.name,'reference',nullif(trim(p.reference),''),'guest',nullif(trim(p.guest),''))
      order by e.ordinality) into tenders
    from jsonb_array_elements(checkout->'payments') with ordinality e(value,ordinality)
    cross join lateral jsonb_to_record(e.value) p(method text,amount numeric,terminal_id smallint,reference text,guest text)
    left join public.pos_terminals t on t.id=p.terminal_id;
  end if;
  return jsonb_build_object('discount_amount',discount_amount,'discount_percent',discount_percent,'payments',tenders,'terminal_id',terminal.id,'terminal_name',terminal.name,'reference',reference,
    'net',net,'tax',tax,'rate',settings.rate,'mode',settings.mode,'total',total);
end;
$$;

create or replace function public.pos_closing_totals(day_to_check date) returns jsonb
language sql stable set search_path = '' as $$
  with paid as (
    select p.terminal_id,p.payment,p.amount from public.day_payment_lines(day_to_check) p
  ), totals as (
    select t.id,t.name,
      coalesce(sum(p.amount) filter (where p.payment='Card'),0) as card,
      coalesce(sum(p.amount) filter (where p.payment='POS Transfer'),0) as transfer,
      count(p.terminal_id) as transactions,coalesce(sum(p.amount),0) as total
    from public.pos_terminals_for_day(day_to_check) t left join paid p on p.terminal_id=t.id group by t.id,t.name
  )
  select jsonb_build_object(
    'terminals',(select jsonb_agg(to_jsonb(t) order by t.id) from totals t),
    'unassigned',(select coalesce(sum(p.amount),0) from paid p where p.payment='POS' and p.terminal_id is null),
    'vat',(select coalesce(sum(s.vat_amount),0) from public.sales s where s.sale_date=day_to_check and not s.voided)
  )
$$;

create or replace function public.record_pos_reconciliation(day_to_check date, counted jsonb, explanation text) returns void
language plpgsql security definer set search_path='' as $$
declare expected jsonb;
begin
  perform public.require_inventory_control('day_close');
  if day_to_check is null or day_to_check>(now() at time zone 'Africa/Lagos')::date then raise exception 'Choose a valid business day.'; end if;
  perform public.require_open_business_day(day_to_check);
  if jsonb_typeof(counted) is distinct from 'object' or length(coalesce(explanation,''))>300 then raise exception 'Check the counted amounts and note.'; end if;
  select jsonb_object_agg(t.id::text,coalesce((select sum(p.amount) from public.day_payment_lines(day_to_check) p where p.terminal_id=t.id),0))
  into expected from public.pos_terminals_for_day(day_to_check) t;
  if exists(select 1 from jsonb_each(expected) e where jsonb_typeof(counted->e.key) is distinct from 'number'
    or (counted->>e.key)::numeric<0 or (counted->>e.key)::numeric<>round((counted->>e.key)::numeric,2))
    or (select count(*) from jsonb_object_keys(counted))<>(select count(*) from jsonb_object_keys(expected)) then
    raise exception 'Enter an actual amount for every POS machine.'; end if;
  if counted<>expected and length(trim(coalesce(explanation,'')))=0 then raise exception 'Add a note explaining POS differences.'; end if;
  insert into public.pos_reconciliations(business_day,expected,actual,note,recorded_by)
    values(day_to_check,expected,counted,trim(coalesce(explanation,'')),auth.uid());
end;
$$;

commit;
