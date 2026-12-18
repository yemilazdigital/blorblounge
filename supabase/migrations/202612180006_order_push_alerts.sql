begin;

create table public.staff_order_push_devices (
  endpoint text primary key,
  staff_id uuid not null references public.staff_profiles(id) on delete cascade,
  workspace text not null,
  updated_at timestamptz not null default now()
);
create table public.staff_order_push_outbox (
  id bigint generated always as identity primary key,
  endpoint text not null references public.staff_order_push_devices(endpoint) on delete cascade,
  notice_id bigint not null references public.staff_notifications(id) on delete cascade,
  created_at timestamptz not null default now(),
  retry_at timestamptz not null default now(),
  lease uuid,
  unique(endpoint,notice_id)
);
alter table public.staff_order_push_devices enable row level security;
alter table public.staff_order_push_outbox enable row level security;
revoke all on public.staff_order_push_devices,public.staff_order_push_outbox from public,anon,authenticated;

create function public.order_alert_role(person public.staff_profiles,workspace text,notice public.staff_notifications)
returns boolean language sql stable set search_path = '' as $$
  select person.status='active' and workspace=any(public.staff_workspace_roles(person))
    and public.staff_shift_allows(person.id,workspace)
    and exists (select 1 from public.shifts s where s.staff_id=person.id and s.clock_out is null)
    and public.staff_notice_for_workspace(person,workspace,notice.audience,notice.subject_staff)
    and case notice.kind
      when 'table-order' then workspace in ('admin','deputy_administrator','manager','cashier','server','staff')
      when 'table-bill' then workspace in ('admin','deputy_administrator','manager','cashier','server','staff')
      when 'pending-sale' then workspace='cashier'
      when 'kitchen-order' then workspace='chef'
      when 'kitchen-order-changed' then workspace='chef'
      when 'service-food-ready' then workspace in ('server','cashier')
      else false end
$$;

create function public.staff_order_alerts() returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(n) order by n.id),'[]'::jsonb) from (
    select a.id,a.kind,a.title,a.detail,a.destination,a.updated_at,a.event_count from public.staff_notifications a
    join public.staff_profiles p on p.id=a.recipient
    where a.recipient=auth.uid() and a.updated_at>=now()-interval '15 minutes'
      and public.order_alert_role(p,public.staff_workspace_role(p,public.requested_staff_workspace()),a)
    order by a.updated_at desc limit 100
  ) n
$$;

create function public.register_staff_order_push(push_endpoint text) returns void
language plpgsql security definer set search_path = '' as $$
declare selected text;
begin
  select public.staff_workspace_role(p,public.requested_staff_workspace()) into selected
  from public.staff_profiles p where p.id=auth.uid() and p.status='active';
  if selected is null or selected not in ('admin','deputy_administrator','manager','cashier','server','staff','chef') then
    raise exception 'Choose an order-handling workspace.';
  end if;
  if length(push_endpoint)>2048 or push_endpoint !~ '^https://(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/[^[:space:]]+$' then
    raise exception 'This browser push service is unsupported.';
  end if;
  delete from public.staff_order_push_devices where endpoint=push_endpoint
    and (staff_id is distinct from auth.uid() or workspace is distinct from selected);
  insert into public.staff_order_push_devices(endpoint,staff_id,workspace) values(push_endpoint,auth.uid(),selected)
    on conflict(endpoint) do update set updated_at=now();
end;
$$;
create function public.unregister_staff_order_push(push_endpoint text) returns void
language sql security definer set search_path = '' as $$
  delete from public.staff_order_push_devices where endpoint=push_endpoint and staff_id=auth.uid()
$$;

create function public.dispatch_staff_order_push() returns void
language plpgsql security definer set search_path = '' as $$
declare token text;
begin
  delete from public.staff_order_push_outbox where created_at < now()-interval '5 minutes';
  if not exists (select 1 from public.staff_order_push_outbox where retry_at<=now()) then return; end if;
  select decrypted_secret into token from vault.decrypted_secrets where name='staff_email_dispatch_token';
  if token is null then return; end if;
  perform net.http_post(url:='https://bilorblounge.com/api/staff-order-push-dispatch',
    headers:=jsonb_build_object('Authorization','Bearer '||token,'Content-Type','application/json'),
    timeout_milliseconds:=30000);
end;
$$;
create function public.enqueue_staff_order_push() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.kind not in ('table-order','table-bill','pending-sale','kitchen-order','kitchen-order-changed','service-food-ready') then return new; end if;
  insert into public.staff_order_push_outbox(endpoint,notice_id)
  select d.endpoint,new.id from public.staff_order_push_devices d join public.staff_profiles p on p.id=d.staff_id
  where d.staff_id=new.recipient and public.order_alert_role(p,d.workspace,new)
  on conflict(endpoint,notice_id) do update set retry_at=now(),lease=null,created_at=now();
  if found then
    begin
      perform public.dispatch_staff_order_push();
    exception when others then
      -- A temporary push transport failure must never prevent saving an order.
      null;
    end;
  end if;
  return new;
end;
$$;
create trigger enqueue_staff_order_push after insert or update of event_count on public.staff_notifications
for each row execute function public.enqueue_staff_order_push();

create function public.claim_staff_order_push() returns table(id bigint,endpoint text,lease uuid)
language sql security definer set search_path = '' as $$
  with candidates as (
    select q.id from public.staff_order_push_outbox q join public.staff_order_push_devices d on d.endpoint=q.endpoint
    join public.staff_notifications n on n.id=q.notice_id join public.staff_profiles p on p.id=d.staff_id
    where q.retry_at<=now() and q.created_at>now()-interval '5 minutes' and n.recipient=d.staff_id
      and public.order_alert_role(p,d.workspace,n)
    order by q.id limit 25 for update of q skip locked
  ) update public.staff_order_push_outbox q set lease=gen_random_uuid(),retry_at=now()+interval '30 seconds'
    from candidates c where q.id=c.id returning q.id,q.endpoint,q.lease
$$;
create function public.finish_staff_order_push(job_id bigint,claim uuid,outcome text) returns void
language plpgsql security definer set search_path = '' as $$
declare expired_endpoint text;
begin
  if outcome='expired' then
    select endpoint into expired_endpoint from public.staff_order_push_outbox where id=job_id and lease=claim;
    if found then delete from public.staff_order_push_devices where endpoint=expired_endpoint; end if;
  elsif outcome='sent' then
    delete from public.staff_order_push_outbox where id=job_id and lease=claim;
  end if;
end;
$$;
revoke all on function public.order_alert_role(public.staff_profiles,text,public.staff_notifications),
  public.staff_order_alerts(),public.register_staff_order_push(text),public.unregister_staff_order_push(text),
  public.dispatch_staff_order_push(),public.enqueue_staff_order_push(),public.claim_staff_order_push(),
  public.finish_staff_order_push(bigint,uuid,text) from public,anon,authenticated;
grant execute on function public.staff_order_alerts(),public.register_staff_order_push(text),public.unregister_staff_order_push(text) to authenticated;
grant execute on function public.claim_staff_order_push(),public.finish_staff_order_push(bigint,uuid,text) to service_role;
select cron.schedule('staff-order-push-dispatch','* * * * *','select public.dispatch_staff_order_push()');
commit;
