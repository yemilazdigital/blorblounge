begin;

create table public.menu_welcome (
  id integer primary key default 1 check (id = 1),
  enabled boolean not null default true,
  autoplay boolean not null default true,
  message text not null default 'Welcome to BiLORB Lounge and Restaurant. Please take a moment to explore our food and drinks menu. We’re glad to have you here.'
    check (length(trim(message)) between 1 and 350),
  language text not null default 'en-NG' check (language in ('en-NG','en-GB','en-US','yo-NG','ig-NG','ha-NG')),
  rate numeric(3,2) not null default 0.95 check (rate between 0.7 and 1.3),
  volume numeric(3,2) not null default 0.8 check (volume between 0.1 and 1)
);

insert into public.menu_welcome default values;
alter table public.menu_welcome enable row level security;
revoke all on public.menu_welcome from public, anon, authenticated;
grant select on public.menu_welcome to authenticated;
grant update (enabled,autoplay,message,language,rate,volume) on public.menu_welcome to authenticated;
create policy menu_welcome_admin_read on public.menu_welcome for select to authenticated using (public.staff_role() = 'admin');
create policy menu_welcome_admin_edit on public.menu_welcome for update to authenticated
  using (public.staff_role() = 'admin') with check (public.staff_role() = 'admin');
create trigger audit_menu_welcome after update on public.menu_welcome
  for each row execute function public.write_audit();

create function public.read_menu_welcome()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object('message',message,'language',language,'rate',rate,'volume',volume,'autoplay',autoplay)
  from public.menu_welcome where id = 1 and enabled;
$$;
revoke all on function public.read_menu_welcome() from public, anon, authenticated;
grant execute on function public.read_menu_welcome() to anon, authenticated;

commit;
