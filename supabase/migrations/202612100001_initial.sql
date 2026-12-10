begin;
create table public.staff_profiles (
  id uuid primary key references auth.users(id),
  name text not null check (length(trim(name)) between 1 and 100),
  role text not null check (role in ('staff','manager','admin'))
);
create function public.staff_role() returns text language sql stable security definer set search_path = '' as $$
  select role from public.staff_profiles where id = auth.uid()
$$;
create table public.menu_categories (
  id bigint generated always as identity primary key, name text not null unique
);
insert into public.menu_categories(name) values
  ('Fast Chop'), ('Soft Drinks'), ('Juice'), ('Swallow Foods'), ('Soups'),
  ('Rice & Pasta'), ('Grills'), ('Sides'), ('Cocktails'), ('Beer & Wine'), ('Spirits'), ('Water');
create table public.menu_items (
  id bigint generated always as identity primary key,
  category_id bigint not null references public.menu_categories(id),
  name text not null check (length(trim(name)) between 1 and 100),
  description text not null default '' check (length(description) <= 500),
  price numeric(12,2) not null check (price >= 0),
  available boolean not null default true
);
create table public.reservations (
  id bigint generated always as identity primary key,
  guest_name text not null check (length(trim(guest_name)) between 1 and 100),
  phone text not null check (phone ~ '^[+0-9 ()-]{7,30}$' and length(regexp_replace(phone, '[^0-9]', '', 'g')) >= 7),
  visit_date date not null, visit_time time not null,
  party_size integer not null check (party_size between 1 and 40),
  notes text not null default '' check (length(notes) <= 500),
  status text not null default 'pending' check (status in ('pending','confirmed','declined','cancelled')),
  created_at timestamptz not null default now()
);
create table public.waitresses (
  id bigint generated always as identity primary key,
  name text not null check (length(trim(name)) between 1 and 100),
  active boolean not null default true
);
create unique index waitress_name_unique on public.waitresses(lower(trim(name)));
create table public.sales (
  id uuid primary key,
  waitress_id bigint not null references public.waitresses(id),
  recorded_by uuid not null default auth.uid() references public.staff_profiles(id),
  amount numeric(12,2) not null check (amount > 0),
  payment text not null check (payment in ('Cash','Transfer','POS','Other')),
  sale_date date not null default ((now() at time zone 'Africa/Lagos')::date),
  notes text not null default '' check (length(notes) <= 500),
  created_at timestamptz not null default now(),
  voided boolean not null default false
);
create table public.shifts (
  id bigint generated always as identity primary key,
  staff_id uuid not null references public.staff_profiles(id),
  clock_in timestamptz not null default now(),
  clock_out timestamptz,
  check (clock_out >= clock_in)
);
create unique index one_open_shift on public.shifts(staff_id) where clock_out is null;
create table public.inventory (
  id bigint generated always as identity primary key,
  name text not null unique check (length(trim(name)) between 1 and 100),
  unit text not null check (length(trim(unit)) between 1 and 30),
  quantity numeric(12,3) not null default 0 check (quantity >= 0)
);
create table public.stock_movements (
  id bigint generated always as identity primary key,
  item_id bigint not null references public.inventory(id),
  delta numeric(12,3) not null check (delta <> 0),
  balance numeric(12,3) not null check (balance >= 0),
  reason text not null check (length(trim(reason)) between 1 and 200),
  actor uuid not null references public.staff_profiles(id),
  created_at timestamptz not null default now()
);
create table public.audit_log (
  id bigint generated always as identity primary key,
  actor uuid references auth.users(id),
  action text not null, entity text not null, record_id text not null,
  before_record jsonb, after_record jsonb, created_at timestamptz not null default now()
);
create function public.write_audit() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
  values (auth.uid(),tg_op,tg_table_name,new.id::text,
    case when tg_op = 'UPDATE' then to_jsonb(old) - array['phone','guest_name','notes'] end,
    to_jsonb(new) - array['phone','guest_name','notes']);
  return new;
end
$$;
do $$
declare t text;
begin
  foreach t in array array['staff_profiles','menu_categories','menu_items','reservations','waitresses','sales','shifts','inventory','stock_movements']
  loop
    execute format('create trigger track_changes after insert or update on public.%I for each row execute function public.write_audit()',t);
  end loop;
end
$$;
create function public.request_table(guest text, contact text, day date, slot time, guests integer, message text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if day + slot <= (now() at time zone 'Africa/Lagos') or day > (now() at time zone 'Africa/Lagos')::date + 365 then
    raise exception 'Choose a future date and time within the next year.';
  end if;
  insert into public.reservations(guest_name,phone,visit_date,visit_time,party_size,notes)
  values (trim(guest),trim(contact),day,slot,guests,coalesce(trim(message),''));
end
$$;
create function public.register_staff(work_email text, display_name text, access_role text) returns void
language plpgsql security definer set search_path = '' as $$
declare account_id uuid;
begin
  if coalesce(public.staff_role(),'') <> 'admin' then raise exception 'Admin access required.'; end if;
  select id into account_id from auth.users where lower(email) = lower(trim(work_email))
    and email_confirmed_at is not null;
  if account_id is null then raise exception 'Create and confirm the user in Supabase Authentication first.'; end if;
  insert into public.staff_profiles(id,name,role) values (account_id,trim(display_name),access_role);
end
$$;
create function public.clock_in() returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role() is null then raise exception 'Staff access required.'; end if;
  insert into public.shifts(staff_id) values (auth.uid()) on conflict (staff_id) where clock_out is null do nothing;
end
$$;
create function public.clock_out() returns void language plpgsql security definer set search_path = '' as $$
begin
  if public.staff_role() is null then raise exception 'Staff access required.'; end if;
  update public.shifts set clock_out = now() where staff_id = auth.uid() and clock_out is null;
end
$$;
create function public.adjust_stock(item bigint, change numeric, note text) returns void
language plpgsql security definer set search_path = '' as $$
declare new_balance numeric(12,3);
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  update public.inventory set quantity = quantity + round(change,3)
    where id = item and quantity + round(change,3) >= 0 returning quantity into new_balance;
  if not found then raise exception 'Item missing or stock would fall below zero.'; end if;
  insert into public.stock_movements(item_id,delta,balance,reason,actor)
    values (item,round(change,3),new_balance,trim(note),auth.uid());
end
$$;
create function public.daily_report(day date) returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare result jsonb;
begin
  if coalesce(public.staff_role(),'') not in ('manager','admin') then raise exception 'Manager access required.'; end if;
  select jsonb_build_object(
    'revenue',coalesce(sum(amount) filter (where not voided),0),
    'sales',count(*) filter (where not voided),
    'voids',count(*) filter (where voided),
    'reservations',(select count(*) from public.reservations where visit_date = day and status = 'confirmed'),
    'shifts',(select count(*) from public.shifts where (clock_in at time zone 'Africa/Lagos')::date = day),
    'waitresses',(select coalesce(jsonb_agg(to_jsonb(t) order by t.revenue desc), '[]'::jsonb) from
      (select w.name,count(*) as sales,sum(s.amount) as revenue from public.sales s join public.waitresses w on w.id=s.waitress_id
       where s.sale_date=day and not s.voided group by w.id,w.name) t))
  into result from public.sales where sale_date = day;
  return result;
end
$$;
revoke all on public.staff_profiles, public.menu_categories, public.menu_items, public.reservations,
  public.waitresses, public.sales, public.shifts, public.inventory, public.stock_movements, public.audit_log from anon, authenticated;
grant select on public.menu_categories,public.menu_items to anon,authenticated;
grant select on public.staff_profiles,public.reservations,public.waitresses,public.sales,public.shifts,
  public.inventory,public.stock_movements,public.audit_log to authenticated;
grant insert (name) on public.menu_categories,public.waitresses to authenticated;
grant insert (category_id,name,description,price,available) on public.menu_items to authenticated;
grant update (category_id,name,description,price,available) on public.menu_items to authenticated;
grant update (status) on public.reservations to authenticated;
grant update (name,active) on public.waitresses to authenticated;
grant insert (id,waitress_id,amount,payment,sale_date,notes) on public.sales to authenticated;
grant update (voided) on public.sales to authenticated;
grant insert (name,unit) on public.inventory to authenticated;
grant update (name,role) on public.staff_profiles to authenticated;
revoke all on function public.register_staff(text,text,text) from public,anon,authenticated;
grant execute on function public.register_staff(text,text,text) to authenticated;
revoke all on function public.staff_role(),public.write_audit(),public.request_table(text,text,date,time,integer,text),
  public.clock_in(),public.clock_out(),public.adjust_stock(bigint,numeric,text),public.daily_report(date) from public,anon,authenticated;
grant execute on function public.staff_role() to anon,authenticated;
grant execute on function public.request_table(text,text,date,time,integer,text) to anon,authenticated;
grant execute on function public.clock_in(),public.clock_out(),public.adjust_stock(bigint,numeric,text),public.daily_report(date) to authenticated;
do $$
declare t text;
begin
  foreach t in array array['staff_profiles','menu_categories','menu_items','reservations','waitresses','sales','shifts','inventory','stock_movements','audit_log']
  loop execute format('alter table public.%I enable row level security',t); end loop;
end
$$;
create policy categories_public on public.menu_categories for select using (true);
create policy categories_admin on public.menu_categories for insert with check (public.staff_role() = 'admin');
create policy items_public on public.menu_items for select using (available or public.staff_role() = 'admin');
create policy items_create on public.menu_items for insert with check (public.staff_role() = 'admin');
create policy items_edit on public.menu_items for update using (public.staff_role() = 'admin');
create policy profiles_read on public.staff_profiles for select using (id=auth.uid() or public.staff_role() in ('manager','admin'));
create policy profiles_edit on public.staff_profiles for update using (public.staff_role()='admin');
create policy reservations_read on public.reservations for select using (public.staff_role() is not null);
create policy reservations_edit on public.reservations for update using (public.staff_role() is not null);
create policy waitresses_read on public.waitresses for select using (public.staff_role() is not null);
create policy waitresses_add on public.waitresses for insert with check (public.staff_role() in ('manager','admin'));
create policy waitresses_edit on public.waitresses for update using (public.staff_role() in ('manager','admin'));
create policy sales_read on public.sales for select using (recorded_by=auth.uid() or public.staff_role() in ('manager','admin'));
create policy sales_create on public.sales for insert with check (
  public.staff_role() is not null and recorded_by=auth.uid()
  and sale_date <= (now() at time zone 'Africa/Lagos')::date
  and exists (select 1 from public.waitresses w where w.id=waitress_id and w.active)
);
create policy sales_void on public.sales for update
  using (public.staff_role() in ('manager','admin') and not voided) with check (public.staff_role() in ('manager','admin') and voided);
create policy shifts_read on public.shifts for select using (staff_id=auth.uid() or public.staff_role() in ('manager','admin'));
create policy inventory_read on public.inventory for select using (public.staff_role() in ('manager','admin'));
create policy inventory_add on public.inventory for insert with check (public.staff_role() in ('manager','admin'));
create policy stock_read on public.stock_movements for select using (public.staff_role() in ('manager','admin'));
create policy audit_read on public.audit_log for select using (public.staff_role() in ('manager','admin'));
create index sales_by_day on public.sales(sale_date);
create index reservations_by_day on public.reservations(visit_date);
commit;

