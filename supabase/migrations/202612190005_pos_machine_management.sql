begin;

-- Historical terminal IDs are retained while active machine names must be unique.
alter table public.pos_terminals drop constraint pos_terminals_name_key;
create unique index pos_terminals_active_name on public.pos_terminals(lower(trim(name))) where retired_on is null;
create sequence public.pos_terminal_id_seq as smallint;
select setval('public.pos_terminal_id_seq',coalesce((select max(id) from public.pos_terminals),1),true);
revoke all on sequence public.pos_terminal_id_seq from public,anon,authenticated;

create function public.require_pos_administrator() returns void
language plpgsql stable security definer set search_path='' as $$
begin
  if public.staff_role_for('sales') is distinct from 'admin' or
    not exists(select 1 from public.staff_profiles p where p.id=auth.uid() and p.role='admin' and p.status='active'
      and public.staff_workspace_role(p,public.requested_staff_workspace())='admin')
  then raise exception 'Administrator access required to manage POS machines.'; end if;
end;
$$;

create function public.list_pos_machines() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.require_pos_administrator();
  return (select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'active',t.retired_on is null,
    'retired_on',t.retired_on) order by (t.retired_on is not null),t.id),'[]'::jsonb)
    from public.pos_terminals t);
end;
$$;

create function public.manage_pos_machine(operation text,terminal_key smallint,terminal_name text,expected_name text) returns smallint
language plpgsql security definer set search_path='' as $$
declare previous public.pos_terminals%rowtype; changed public.pos_terminals%rowtype;
  name_to_save text:=trim(coalesce(terminal_name,''));
begin
  perform public.require_pos_administrator();
  if operation is null or operation not in ('add','edit','deactivate') then raise exception 'Choose a valid POS operation.'; end if;
  if operation<>'deactivate' and length(name_to_save) not between 1 and 80 then raise exception 'Enter a POS name of 1 to 80 characters.'; end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pos-machine-management',0));
  if operation='add' then
    if terminal_key is not null then raise exception 'Choose Add POS machine.'; end if;
  else
    select * into previous from public.pos_terminals where id=terminal_key for update;
    if not found or previous.retired_on is not null then raise exception 'This POS machine is no longer active. Refresh the list.'; end if;
    if previous.name is distinct from expected_name then raise exception 'This POS machine changed. Refresh the list.'; end if;
  end if;
  if operation<>'deactivate' and exists(select 1 from public.pos_terminals t
    where t.retired_on is null and lower(trim(t.name))=lower(name_to_save) and t.id is distinct from terminal_key)
  then raise exception 'An active POS machine already uses that name.'; end if;
  if operation='add' then
    insert into public.pos_terminals(id,name,activated_on)
      values(nextval('public.pos_terminal_id_seq')::smallint,name_to_save,(now() at time zone 'Africa/Lagos')::date)
      returning * into changed;
  elsif operation='edit' then
    update public.pos_terminals set name=name_to_save where id=terminal_key returning * into changed;
  else
    update public.pos_terminals set retired_on=(now() at time zone 'Africa/Lagos')::date where id=terminal_key returning * into changed;
  end if;
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
    values(auth.uid(),upper(operation),'pos_terminals',changed.id::text,
      case when operation<>'add' then to_jsonb(previous) end,to_jsonb(changed));
  return changed.id;
end;
$$;
revoke all on function public.require_pos_administrator(),public.list_pos_machines(),
  public.manage_pos_machine(text,smallint,text,text) from public,anon,authenticated;
grant execute on function public.list_pos_machines(),public.manage_pos_machine(text,smallint,text,text) to authenticated;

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
    -- Lock the selected machines until checkout finishes, including split payments.
    perform t.id from public.pos_terminals t
      where t.id in (select p.terminal_id from jsonb_to_recordset(checkout->'payments') p(terminal_id smallint))
      order by t.id for share;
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
    select t.id,case when t.retired_on is not null and day_to_check>=t.retired_on
        and exists(select 1 from public.pos_terminals other where other.id<>t.id and other.retired_on is null
          and lower(trim(other.name))=lower(trim(t.name))) then t.name || ' (inactive)' else t.name end as name,
      coalesce(sum(p.amount) filter (where p.payment='Card'),0) as card,
      coalesce(sum(p.amount) filter (where p.payment='POS Transfer'),0) as transfer,
      count(p.terminal_id) as transactions,coalesce(sum(p.amount),0) as total
    from public.pos_terminals_for_day(day_to_check) t left join paid p on p.terminal_id=t.id group by t.id,t.name,t.retired_on
  )
  select jsonb_build_object(
    'terminals',(select jsonb_agg(to_jsonb(t) order by t.id) from totals t),
    'unassigned',(select coalesce(sum(p.amount),0) from paid p where p.payment='POS' and p.terminal_id is null),
    'vat',(select coalesce(sum(s.vat_amount),0) from public.sales s where s.sale_date=day_to_check and not s.voided)
  )
$$;

commit;
