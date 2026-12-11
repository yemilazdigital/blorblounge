begin;

-- Keep the register IDs used by sales and link staff by their stable profile ID.
alter table public.waitresses
  add column staff_id uuid unique references public.staff_profiles(id) on delete restrict;

drop index public.waitress_name_unique;
create unique index waitress_name_unique on public.waitresses(lower(trim(name))) where staff_id is null;

alter policy waitresses_edit on public.waitresses
  using (staff_id is null and public.staff_role() in ('manager','admin'))
  with check (staff_id is null and public.staff_role() in ('manager','admin'));

-- Reuse an existing register entry when exactly one staff waitress has that name.
with unambiguous_names as (
  select lower(trim(name)) as name_key
  from public.staff_profiles
  where role = 'waitress'
  group by lower(trim(name))
  having count(*) = 1
)
update public.waitresses w
set staff_id = p.id, name = p.name, active = true
from public.staff_profiles p
join unambiguous_names n on n.name_key = lower(trim(p.name))
where p.role = 'waitress' and lower(trim(w.name)) = n.name_key;

insert into public.waitresses (staff_id,name)
select p.id,p.name from public.staff_profiles p
where p.role = 'waitress'
on conflict (staff_id) do nothing;

create function public.sync_waitress_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.role = 'waitress' then
    insert into public.waitresses (staff_id,name,active) values (new.id,new.name,true)
    on conflict (staff_id) do update set name = excluded.name, active = true
      where (waitresses.name,waitresses.active) is distinct from (excluded.name,excluded.active);
  elsif tg_op = 'UPDATE' then
    if old.role = 'waitress' then
      update public.waitresses set active = false where staff_id = new.id and active;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.sync_waitress_staff_profile() from public, anon, authenticated;

create trigger sync_waitress_staff_profile
after insert or update of name, role on public.staff_profiles
for each row execute function public.sync_waitress_staff_profile();

commit;
