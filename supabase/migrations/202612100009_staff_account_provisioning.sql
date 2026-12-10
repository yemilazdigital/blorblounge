begin;

-- The endpoint uses this check before creating an Auth user. It also confirms
-- that this migration is installed before any account creation is attempted.
create function public.can_provision_staff() returns boolean
language sql stable security invoker set search_path = '' as $$
  select coalesce(public.staff_role() = 'admin', false)
$$;
revoke all on function public.can_provision_staff() from public, anon, authenticated;
grant execute on function public.can_provision_staff() to authenticated;

create function public.provision_staff_profile() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  setup jsonb := new.raw_app_meta_data -> 'bilorb_staff_setup';
begin
  -- Auth adds this server-only metadata, then confirms the email in
  -- the same transaction as account creation.
  if setup is null or exists (select 1 from public.staff_profiles where id = new.id) then
    return new;
  end if;
  if not exists (
    select 1 from public.staff_profiles
    where id = (setup ->> 'created_by')::uuid and role = 'admin'
  ) then
    raise exception 'Admin access required.';
  end if;
  insert into public.staff_profiles(id, name, role)
  values (new.id, trim(setup ->> 'name'), setup ->> 'role');
  return new;
end;
$$;
revoke all on function public.provision_staff_profile() from public, anon, authenticated;
create trigger provision_staff_profile after update of email_confirmed_at on auth.users
  for each row when (old.email_confirmed_at is null and new.email_confirmed_at is not null)
  execute function public.provision_staff_profile();

commit;
