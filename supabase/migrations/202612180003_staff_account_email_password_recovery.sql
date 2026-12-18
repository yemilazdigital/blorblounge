begin;

-- Only account-management workspaces may read the actual sign-in email.
create function public.staff_account_email_directory()
returns table(id uuid, email text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce(public.staff_role_for('accounts'),'') not in ('admin','manager') then
    raise exception 'Staff account management access required.';
  end if;
  return query
    select p.id, u.email::text
    from public.staff_profiles p join auth.users u on u.id=p.id
    where p.permanent_removal is null and u.deleted_at is null;
end;
$$;

create table public.staff_password_reset_requests (
  id uuid primary key default gen_random_uuid(),
  target uuid not null references public.staff_profiles(id),
  requested_by uuid not null references public.staff_profiles(id),
  requested_at timestamptz not null default now(),
  queued_at timestamptz
);
create index staff_password_reset_requests_target_time on public.staff_password_reset_requests(target,requested_at desc);
alter table public.staff_password_reset_requests enable row level security;
revoke all on public.staff_password_reset_requests from public,anon,authenticated;

-- Reserve a rate-limited request as the caller, before the server uses
-- its privileged Auth key. The password and recovery token are never returned.
create function public.request_staff_password_reset(target uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor public.staff_profiles%rowtype;
  person public.staff_profiles%rowtype;
  selected_role text;
  recipient text;
  request_id uuid;
begin
  if target is null or target=auth.uid() then
    raise exception 'Choose another staff account.';
  end if;
  perform 1 from public.staff_profiles where id in (target,auth.uid()) order by id for update;
  select * into actor from public.staff_profiles where id=auth.uid() and status='active';
  selected_role := public.staff_workspace_role(actor,public.requested_staff_workspace());
  if coalesce(selected_role,'') not in ('admin','deputy_administrator')
    or public.staff_role_for('accounts') is distinct from 'admin' then
    raise exception 'Only an Administrator or Deputy Administrator can request a staff password reset.';
  end if;
  select * into person from public.staff_profiles where id=target and status='active' and permanent_removal is null;
  if not found then raise exception 'Choose an active staff account.'; end if;
  if selected_role='deputy_administrator' and (person.role='admin' or person.deputy_administrator) then
    raise exception 'Only an Administrator can reset an Administrator account.';
  end if;
  select u.email into recipient from auth.users u where u.id=target and u.deleted_at is null;
  if recipient is null or trim(recipient)='' then raise exception 'This account has no sign-in email.'; end if;
  if exists(select 1 from public.staff_password_reset_requests r
    where r.target=person.id and r.requested_at>now()-interval '1 minute') then
    raise exception 'A reset was requested recently. Wait one minute before trying again.';
  end if;
  insert into public.staff_password_reset_requests(target,requested_by)
    values(person.id,actor.id) returning id into request_id;
  insert into public.audit_log(actor,action,entity,record_id,after_record)
    values(actor.id,'PASSWORD RESET REQUESTED','staff_profiles',person.id::text,
      jsonb_build_object('request_id',request_id));
  return jsonb_build_object('request_id',request_id,'email',recipient,'name',person.name);
end;
$$;

-- Trusted server only: queue a branded email using the existing Resend outbox.
create function public.queue_staff_password_reset_email(request_key uuid, recovery_hash text, expected_email text) returns void
language plpgsql security definer set search_path = '' as $$
declare
  reset_request public.staff_password_reset_requests%rowtype;
  recipient text;
  staff_name text;
  recovery_url text;
begin
  if recovery_hash is null or recovery_hash !~ '^[A-Za-z0-9_-]{16,256}$' then
    raise exception 'Invalid recovery token.';
  end if;
  select * into reset_request from public.staff_password_reset_requests where id=request_key for update;
  if not found then raise exception 'Reset request not found.'; end if;
  if reset_request.queued_at is not null then return; end if;
  if reset_request.requested_at < now()-interval '5 minutes' then raise exception 'Reset request expired.'; end if;
  select u.email,p.name into recipient,staff_name from public.staff_profiles p
    join auth.users u on u.id=p.id where p.id=reset_request.target and p.status='active'
      and p.permanent_removal is null and u.deleted_at is null;
  if recipient is null or lower(recipient) is distinct from lower(expected_email) then
    raise exception 'The staff member''s email or access changed.';
  end if;
  recovery_url := 'https://bilorblounge.com/staff/#password-reset=' || recovery_hash;
  insert into public.staff_email_outbox(recipient,subject,message)
    values(recipient,'BiLORB Team Portal password reset',
      'Hello ' || staff_name || E',\n\nYour team administrator requested a password reset. Use the secure link below to choose your own new password.\n\n'
      || recovery_url || E'\n\nIf you did not expect this message, contact your administrator. Do not share the link.\n\nBiLORB Lounge & Restaurant');
  update public.staff_password_reset_requests set queued_at=now() where id=request_key;
end;
$$;

revoke all on function public.staff_account_email_directory(),
  public.request_staff_password_reset(uuid),
  public.queue_staff_password_reset_email(uuid,text,text) from public,anon,authenticated;
grant execute on function public.staff_account_email_directory(),public.request_staff_password_reset(uuid) to authenticated;
grant execute on function public.queue_staff_password_reset_email(uuid,text,text) to service_role;

commit;
