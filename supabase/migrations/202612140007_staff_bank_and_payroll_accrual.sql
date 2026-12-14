begin;

create or replace function public.manager_permission_keys() returns text[]
language sql immutable set search_path = '' as $$
  select array['sales','reservations','orders','programme','gallery','team','roster','stock','reports',
    'audit','menu','accounts','attendance','shortfalls','inventory_purchases','daily_profit','stock_losses',
    'cost_history','stock_counts','cash_reconciliation','day_close','operating_expenses','supplier_balances',
    'purchase_corrections','payroll_payments']::text[]
$$;

create table public.staff_payment_accounts (
  staff_id uuid primary key references public.staff_profiles(id),
  bank_name text not null check (length(bank_name) between 1 and 100),
  account_holder text not null check (length(account_holder) between 1 and 120),
  account_number text not null check (account_number ~ '^[0-9]{10}$'),
  revision uuid not null default gen_random_uuid(),
  updated_at timestamptz not null default clock_timestamp()
);
alter table public.staff_payment_accounts enable row level security;
revoke all on public.staff_payment_accounts from public,anon,authenticated;

alter table public.payroll_entries add column acknowledged_at timestamptz,
  add column payment_account_revision uuid,
  add constraint payroll_acknowledgment_is_for_payment check (acknowledged_at is null or kind = 'payment');

create function public.can_record_staff_payment(target uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.staff_profiles p where p.id = target and (
      public.staff_role() = 'admin' or (
        public.staff_role_for('payroll_payments') = 'manager' and p.id <> auth.uid()
        and not p.deputy_administrator and p.role not in ('admin','manager')
        and p.secondary_role is distinct from 'manager'
      )
    )
  )
$$;
revoke all on function public.can_record_staff_payment(uuid) from public,anon,authenticated;
grant execute on function public.can_record_staff_payment(uuid) to authenticated;

alter policy payroll_read on public.payroll_entries using (
  (staff_id = auth.uid() and public.staff_role() is not null) or public.can_record_staff_payment(staff_id)
);

create function public.payroll_payment_staff()
returns table(id uuid,name text,role text,status text)
language sql stable security definer set search_path = '' as $$
  select p.id,p.name,p.role,p.status from public.staff_profiles p
  where public.can_record_staff_payment(p.id)
  order by p.status = 'active' desc,p.name,p.id
$$;

create function public.save_my_payment_account(bank text, holder text, account text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.staff_profiles where id=auth.uid() and status='active' for update;
  if not found or public.staff_role() is null then raise exception 'Select an active staff workspace.'; end if;
  if length(trim(coalesce(bank,''))) not between 1 and 100
    or length(trim(coalesce(holder,''))) not between 1 and 120
    or coalesce(trim(account),'') !~ '^[0-9]{10}$' then
    raise exception 'Enter the bank name, account holder and a 10-digit account number.';
  end if;
  insert into public.staff_payment_accounts as current_account(staff_id,bank_name,account_holder,account_number)
  values(auth.uid(),trim(bank),trim(holder),trim(account))
  on conflict (staff_id) do update set bank_name=excluded.bank_name,account_holder=excluded.account_holder,
    account_number=excluded.account_number,revision=gen_random_uuid(),updated_at=clock_timestamp()
  where (current_account.bank_name,current_account.account_holder,current_account.account_number) is distinct from
    (excluded.bank_name,excluded.account_holder,excluded.account_number);
end;
$$;

create function public.staff_payment_account(target uuid,reveal boolean default false)
returns table(bank_name text,account_holder text,account_number text,last_four text,revision uuid,updated_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select account.bank_name,account.account_holder,case when reveal then account.account_number end,
    right(account.account_number,4),account.revision,account.updated_at
  from public.staff_payment_accounts account
  where account.staff_id=target and (
    (target=auth.uid() and public.staff_role() is not null) or public.can_record_staff_payment(target)
  )
$$;

-- Daily shares are computed in Lagos calendar time, with the last fraction of a
-- kobo distributed across days by cumulative rounding. No scheduled job is needed.
create function public.staff_salary_accrual(target uuid, period date, as_at date)
returns table(accrued numeric, monthly_base numeric, days_earned integer, days_in_month integer, daily_amount numeric)
language sql stable set search_path = '' as $$
  with rates as (
    select distinct on (effective_day) effective_day,amount
    from (
      select (created_at at time zone 'Africa/Lagos')::date as effective_day,amount,created_at,id
      from public.payroll_entries
      where staff_id = target and kind = 'salary' and created_at < ((period + interval '1 month')::timestamp at time zone 'Africa/Lagos')
    ) schedule
    order by effective_day desc,created_at desc,id desc
  ), calendar as (
    select period + i as day,i,((period + interval '1 month')::date - period) as days
    from generate_series(0,((period + interval '1 month')::date - period) - 1) i
  ), daily as (
    select c.day,c.days,round(rate.amount * (c.i+1)/c.days,2) - round(rate.amount*c.i/c.days,2) as share
    from calendar c left join lateral (
      select amount from rates where effective_day <= c.day order by effective_day desc limit 1
    ) rate on true
  )
  select coalesce(sum(share) filter(where day <= as_at),0), coalesce(sum(share),0),
    (count(share) filter(where day <= as_at))::integer, max(days), coalesce(max(share) filter(where day = as_at),0)
  from daily
$$;

create function public.staff_payroll_month(target uuid, period date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  today date := (now() at time zone 'Africa/Lagos')::date;
  earned record;
  paid public.payroll_entries%rowtype;
  bonus numeric;
begin
  if not coalesce((target=auth.uid() and public.staff_role() is not null) or public.can_record_staff_payment(target),false)
    then raise exception 'Payroll access required.'; end if;
  if period is null or not isfinite(period) or extract(day from period) <> 1 or period < date '2000-01-01'
    or period > (date_trunc('month',today::timestamp) + interval '1 month')::date then
    raise exception 'Choose a valid payroll month.';
  end if;
  select * into earned from public.staff_salary_accrual(target,period,today);
  select * into paid from public.payroll_entries where staff_id=target and kind='payment' and pay_month=period;
  select coalesce(sum(amount),0) into bonus from public.payroll_entries where staff_id=target and kind='bonus' and pay_month=period;
  return jsonb_build_object(
    'month',period,'accrued',case when paid.id is null then earned.accrued else paid.base_salary end,
    'monthly_base',coalesce(paid.base_salary,earned.monthly_base),'days_earned',earned.days_earned,
    'days_in_month',earned.days_in_month,'daily_amount',earned.daily_amount,'bonus',coalesce(paid.bonus_total,bonus),'paid_at',paid.created_at,
    'payment_id',paid.id,'amount_paid',paid.amount,'acknowledged_at',paid.acknowledged_at
  );
end;
$$;

create function public.mark_staff_salary_paid(
  target uuid, period date, deduction numeric, payment_reference text, bank_revision uuid, expected_net numeric
) returns bigint language plpgsql security definer set search_path = '' as $$
declare
  existing public.payroll_entries%rowtype;
  preview jsonb;
  balance numeric;
  salary numeric;
  bonus numeric;
  reference text := trim(coalesce(payment_reference,''));
  new_payment bigint;
begin
  if not public.can_record_staff_payment(target) then raise exception 'Salary payment access required.'; end if;
  perform 1 from public.staff_profiles where id in (auth.uid(),target) order by id for update;
  if not public.can_record_staff_payment(target) then raise exception 'Salary payment access required.'; end if;
  if length(reference) not between 1 and 500 then raise exception 'Enter the reference for the completed bank payment.'; end if;
  if not isfinite(period) or period is null or extract(day from period) <> 1 or
    period > date_trunc('month',now() at time zone 'Africa/Lagos')::date then
    raise exception 'Choose the current or a past payroll month.';
  end if;
  select * into existing from public.payroll_entries where staff_id=target and kind='payment' and pay_month=period;
  if found then
    if existing.recorded_by=auth.uid() and existing.note=reference and existing.deducted=deduction
      and existing.payment_account_revision=bank_revision and existing.amount=expected_net then
      return existing.id;
    end if;
    raise exception 'This month has already been marked paid.';
  end if;
  if bank_revision is null or not exists (
    select 1 from public.staff_payment_accounts where staff_id=target and revision=bank_revision
  ) then raise exception 'Bank details are missing or changed. Refresh and review them before recording the payment.'; end if;
  preview := public.staff_payroll_month(target,period);
  salary := (preview->>'monthly_base')::numeric;
  bonus := (preview->>'bonus')::numeric;
  if salary <= 0 then raise exception 'No base salary was set for this payroll month.'; end if;
  balance := (public.payroll_summary(target)->>'balance')::numeric;
  if deduction is null or deduction = 'NaN'::numeric or deduction < 0 or deduction <> round(deduction,2)
    or (deduction > 0 and deduction > balance) or deduction >= salary + bonus then
    raise exception 'Enter a valid approved deduction that leaves a positive net payment.';
  end if;
  if expected_net is distinct from (salary + bonus - deduction) then
    raise exception 'Payroll totals changed. Refresh and review the net amount before recording payment.';
  end if;
  insert into public.payroll_entries(staff_id,recorded_by,kind,amount,note,pay_month,base_salary,bonus_total,deducted,payment_account_revision)
  values(target,auth.uid(),'payment',expected_net,reference,period,salary,bonus,deduction,bank_revision)
  returning id into new_payment;
  return new_payment;
end;
$$;

create function public.acknowledge_staff_salary_payment(payment_id bigint) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role() is null then raise exception 'Select an active staff workspace.'; end if;
  update public.payroll_entries set acknowledged_at=coalesce(acknowledged_at,clock_timestamp())
  where id=payment_id and staff_id=auth.uid() and kind='payment';
  if not found then raise exception 'Only the staff member receiving payment can acknowledge it.'; end if;
end;
$$;

revoke all on function public.staff_salary_accrual(uuid,date,date),public.payroll_payment_staff(),
  public.save_my_payment_account(text,text,text),public.staff_payment_account(uuid,boolean),public.staff_payroll_month(uuid,date),
  public.mark_staff_salary_paid(uuid,date,numeric,text,uuid,numeric),public.acknowledge_staff_salary_payment(bigint)
  from public,anon,authenticated;
grant execute on function public.payroll_payment_staff(),public.save_my_payment_account(text,text,text),
  public.staff_payment_account(uuid,boolean),public.staff_payroll_month(uuid,date),
  public.mark_staff_salary_paid(uuid,date,numeric,text,uuid,numeric),public.acknowledge_staff_salary_payment(bigint)
  to authenticated;

create or replace function public.record_payroll_entry(
  target uuid, entry_kind text, value numeric, reason text,
  period date default null, earned_week date default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  summary jsonb;
  balance numeric;
begin
  if public.staff_role() is distinct from 'admin' then
    raise exception 'Only administrators can manage payroll.';
  end if;
  -- Serialize changes for the same employee, including balance checks and payment snapshots.
  perform 1 from public.staff_profiles where id = target for update;
  if not found then raise exception 'Choose a registered staff member.'; end if;
  if reason is null or length(trim(reason)) not between 1 and 500 then
    raise exception 'Enter a reason or payment reference.';
  end if;
  if entry_kind = 'payment' then raise exception 'Use Mark paid in the payroll payment panel.'; end if;
  if entry_kind is null or entry_kind not in ('salary', 'bonus', 'debt', 'repayment') then
    raise exception 'Choose a valid payroll entry.';
  end if;
  if value is null or value = 'NaN'::numeric or value < 0 or value > 9999999999.99
      or value <> round(value, 2) or value = 0 then
    raise exception 'Enter a valid naira amount with up to two decimal places.';
  end if;
  if entry_kind = 'bonus' then
    if period is null or extract(day from period) <> 1 then raise exception 'Choose a payroll month.'; end if;
    if exists (select 1 from public.payroll_entries
      where staff_id = target and kind = 'payment' and pay_month = period) then
      raise exception 'This month has already been marked paid.';
    end if;
  else
    period := null;
  end if;
  if entry_kind = 'bonus' and earned_week is null then raise exception 'Choose the week-ending date.'; end if;
  if entry_kind <> 'bonus' then earned_week := null; end if;

  summary := public.payroll_summary(target);
  balance := (summary->>'balance')::numeric;
  if entry_kind = 'repayment' and value > balance then raise exception 'Repayment exceeds the outstanding balance.'; end if;
  insert into public.payroll_entries
    (staff_id, recorded_by, kind, amount, note, pay_month, week_ending)
  values (target, auth.uid(), entry_kind, value, trim(reason), period, earned_week);
end;
$$;

commit;
