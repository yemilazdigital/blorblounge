begin;

create table public.staff_messages (
  id bigint generated always as identity primary key,
  sender_id uuid not null references public.staff_profiles(id),
  subject text not null check (char_length(btrim(subject)) between 1 and 120),
  body text not null check (char_length(btrim(body)) between 1 and 4000),
  sent_at timestamptz not null default now()
);

create table public.staff_message_recipients (
  message_id bigint references public.staff_messages(id) on delete cascade,
  staff_id uuid references public.staff_profiles(id),
  read_at timestamptz,
  primary key (message_id, staff_id)
);

create index staff_messages_sender_idx on public.staff_messages(sender_id, id desc);
create index staff_message_recipients_inbox_idx on public.staff_message_recipients(staff_id, message_id desc);
alter table public.staff_messages enable row level security;
alter table public.staff_message_recipients enable row level security;
revoke all on public.staff_messages, public.staff_message_recipients from public, anon, authenticated;

create function public.staff_message_directory()
returns table (id uuid, name text, role text)
language sql stable security definer set search_path = '' as $$
  select p.id, p.name, p.role from public.staff_profiles p
  where public.staff_role() is not null and p.status = 'active' and p.id <> auth.uid()
  order by p.name, p.id
$$;

create function public.send_staff_message(recipient_ids uuid[], message_subject text, message_body text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  recipients uuid[];
  new_message bigint;
begin
  select array_agg(distinct id) into recipients from unnest(recipient_ids) as r(id);
  if coalesce(cardinality(recipients),0) = 0 or array_position(recipients,null) is not null
    or actor = any(recipients) then
    raise exception 'Choose at least one other staff member.';
  end if;
  if message_subject is null or char_length(btrim(message_subject)) not between 1 and 120
    or message_body is null or char_length(btrim(message_body)) not between 1 and 4000 then
    raise exception 'Enter a subject and a message within the length limits.';
  end if;
  perform p.id from public.staff_profiles p
  where p.id = actor or p.id = any(recipients) order by p.id for share;
  if public.staff_role() is null then raise exception 'Active staff access required.'; end if;
  if (select count(*) from public.staff_profiles where id = any(recipients) and status = 'active')
    <> cardinality(recipients) then
    raise exception 'A selected recipient is no longer active. Reopen Messages to refresh the staff directory.';
  end if;
  insert into public.staff_messages(sender_id,subject,body)
  values(actor,btrim(message_subject),btrim(message_body)) returning id into new_message;
  insert into public.staff_message_recipients(message_id,staff_id)
  select new_message, id from unnest(recipients) as r(id);
end;
$$;

create function public.list_staff_messages(sent boolean, before_id bigint default null)
returns table (id bigint, sender_id uuid, sender_name text, subject text, body text,
  sent_at timestamptz, unread boolean, recipients text[])
language sql stable security definer set search_path = '' as $$
  select m.id, m.sender_id, s.name, m.subject, m.body, m.sent_at,
    r.staff_id is not null and r.read_at is null,
    case when sent then array(
      select p.name from public.staff_message_recipients delivery
      join public.staff_profiles p on p.id = delivery.staff_id
      where delivery.message_id = m.id order by p.name, p.id
    ) end
  from public.staff_messages m join public.staff_profiles s on s.id = m.sender_id
  left join public.staff_message_recipients r on r.message_id = m.id and r.staff_id = auth.uid()
  where public.staff_role() is not null and (before_id is null or m.id < before_id)
    and case when sent then m.sender_id = auth.uid() else r.staff_id is not null end
  order by m.id desc limit 26
$$;

create function public.mark_staff_message_read(target bigint)
returns void language sql security definer set search_path = '' as $$
  update public.staff_message_recipients set read_at = now()
  where message_id = target and staff_id = auth.uid() and read_at is null
    and public.staff_role() is not null
$$;

revoke all on function public.staff_message_directory(), public.send_staff_message(uuid[],text,text),
  public.list_staff_messages(boolean,bigint), public.mark_staff_message_read(bigint) from public, anon, authenticated;
grant execute on function public.staff_message_directory(), public.send_staff_message(uuid[],text,text),
  public.list_staff_messages(boolean,bigint), public.mark_staff_message_read(bigint) to authenticated;

commit;
