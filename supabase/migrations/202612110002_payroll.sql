begin;

create table public.payroll_entries (
  id bigint generated always as identity primary key,
  staff_id uuid not null references public.staff_profiles(id),
  recorded_by uuid not null references public.staff_profiles(id),
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('salary', 'bonus', 'debt', 'repayment', 'payment')),
  amount numeric(12,2) not null check (amount > 0),
  note text not null check (length(trim(note)) between 1 and 500),
  pay_month date,
  week_ending date,
  base_salary numeric(12,2),
  bonus_total numeric(12,2),
  deducted numeric(12,2)
);
create index payroll_staff_history on public.payroll_entries (staff_id, id desc);
create unique index payroll_one_payment_per_month on public.payroll_entries (staff_id, pay_month)
  where kind = 'payment';

alter table public.payroll_entries enable row level security;
revoke all on public.payroll_entries from public, anon, authenticated;
grant select on public.payroll_entries to authenticated;
create policy payroll_read on public.payroll_entries for select to authenticated
  using (staff_id = auth.uid() or public.staff_role() = 'admin');

create function public.payroll_summary(target uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object(
    'salary', (select amount from public.payroll_entries
      where staff_id = target and kind = 'salary' order by id desc limit 1),
    'balance', coalesce((select sum(case kind when 'debt' then amount
      when 'repayment' then -amount when 'payment' then -deducted else 0 end)
      from public.payroll_entries where staff_id = target), 0)
  );
$$;

create function public.record_payroll_entry(
  target uuid, entry_kind text, value numeric, reason text,
  period date default null, earned_week date default null
) returns void language plpgsql security definer set search_path = '' as $$
declare
  summary jsonb;
  salary numeric;
  bonuses numeric;
  balance numeric;
  deduction numeric;
  entry_amount numeric;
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
  if entry_kind is null or entry_kind not in ('salary', 'bonus', 'debt', 'repayment', 'payment') then
    raise exception 'Choose a valid payroll entry.';
  end if;
  if value is null or value = 'NaN'::numeric or value < 0 or value > 9999999999.99
      or value <> round(value, 2) or (value = 0 and entry_kind <> 'payment') then
    raise exception 'Enter a valid naira amount with up to two decimal places.';
  end if;
  if entry_kind in ('bonus', 'payment') then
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
  entry_amount := value;
  if entry_kind = 'repayment' and value > balance then raise exception 'Repayment exceeds the outstanding balance.'; end if;
  if entry_kind = 'payment' then
    salary := (summary->>'salary')::numeric;
    if salary is null then raise exception 'Set the monthly salary first.'; end if;
    select coalesce(sum(amount),0) into bonuses from public.payroll_entries
      where staff_id = target and kind = 'bonus' and pay_month = period;
    if value > balance or value >= salary + bonuses then
      raise exception 'Deduction must stay within the outstanding balance and leave a positive net payment.';
    end if;
    deduction := value;
    entry_amount := salary + bonuses - deduction;
  end if;
  insert into public.payroll_entries
    (staff_id, recorded_by, kind, amount, note, pay_month, week_ending, base_salary, bonus_total, deducted)
  values (target, auth.uid(), entry_kind, entry_amount, trim(reason), period, earned_week, salary, bonuses, deduction);
end;
$$;

revoke all on function public.payroll_summary(uuid),
  public.record_payroll_entry(uuid,text,numeric,text,date,date) from public, anon, authenticated;
grant execute on function public.payroll_summary(uuid),
  public.record_payroll_entry(uuid,text,numeric,text,date,date) to authenticated;
commit;
