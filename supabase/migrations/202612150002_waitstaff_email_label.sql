create or replace function public.queue_staff_email() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  registered_email text;
  notice text;
  subject_line text;
  staff_message text;
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from auth.users where id = new.id and raw_app_meta_data ? 'bilorb_staff_setup') then
      return new;
    end if;
    subject_line := 'Welcome to the BiLORB Team Portal';
    notice := 'A staff account was created.';
    staff_message := 'Your Team Portal account is ready. Sign in at https://bilorblounge.com/staff/ with your registered email and the initial password provided by your administrator.';
  else
    notice := concat_ws(E'\n',
      case when old.secondary_role is distinct from new.secondary_role then
        case when new.secondary_role is null then 'Second workspace role removed.'
          else 'Second workspace role set to ' || case when new.secondary_role = 'server' then 'Waitstaff' else replace(new.secondary_role, '_', ' ') end || '.' end end,
      case when old.deputy_administrator and new.deputy_administrator
        and old.deputy_workspace_role is distinct from new.deputy_workspace_role then
        'Deputy work role set to ' || case when coalesce(new.deputy_workspace_role,new.role) = 'server' then 'Waitstaff' else replace(coalesce(new.deputy_workspace_role,new.role), '_', ' ') end || '.' end,
      case when (to_jsonb(old) ->> 'deputy_administrator') is distinct from (to_jsonb(new) ->> 'deputy_administrator') then
        case when to_jsonb(new) ->> 'deputy_administrator' = 'true' then 'Deputy Administrator access was granted.'
          else 'Deputy Administrator access was revoked. Previous job permissions apply again.' end end,
      case when old.status is distinct from new.status then
        case new.status when 'active' then 'Team Portal access was restored.'
          when 'suspended' then 'Team Portal access was suspended.'
          when 'archived' then 'The account was archived and Team Portal access was removed.' end end,
      case when old.role is distinct from new.role then
        format('Portal role changed from %s to %s.',
          case when old.role = 'server' then 'Waitstaff' else replace(old.role, '_', ' ') end,
          case when new.role = 'server' then 'Waitstaff' else replace(new.role, '_', ' ') end) end,
      case when old.manager_access_enabled is distinct from new.manager_access_enabled and 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) then
        case when new.manager_access_enabled then 'Manager access was granted.' else 'Manager access was revoked.' end end,
      (select 'Manager permissions granted: ' || string_agg(initcap(permission), ', ' order by permission)
       from unnest(old.manager_access_revoked) as entry(permission)
       where 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and permission <> all(new.manager_access_revoked)),
      (select 'Manager permissions revoked: ' || string_agg(initcap(permission), ', ' order by permission)
       from unnest(new.manager_access_revoked) as entry(permission)
       where 'manager' in (new.role,new.secondary_role,new.deputy_workspace_role) and permission <> all(old.manager_access_revoked)));
    if notice = '' then return new; end if;
    subject_line := 'BiLORB Team Portal access updated';
    staff_message := notice;
  end if;

  select email into registered_email from auth.users where id = new.id;
  if nullif(trim(registered_email), '') is not null then
    insert into public.staff_email_outbox (recipient, subject, message)
    values (registered_email, subject_line, format(E'Hello %s,\n\n%s\n\nBiLORB Lounge & Restaurant', new.name, staff_message));
  end if;
  insert into public.staff_email_outbox (recipient, subject, message)
  values ('bilorblounge@gmail.com', case when tg_op = 'INSERT' then 'New BiLORB Team Portal account' else subject_line end,
    format(E'%s\n\nStaff member: %s\nRegistered email: %s\nCurrent role: %s', notice, new.name,
      coalesce(registered_email, 'Unavailable'), case when new.role = 'server' then 'Waitstaff' else replace(new.role, '_', ' ') end));
  return new;
end;
$$;
