begin;

grant delete on public.menu_items to authenticated;
create policy items_delete on public.menu_items
  for delete to authenticated using (public.staff_role() = 'admin');

create function public.audit_menu_item_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.audit_log(actor, action, entity, record_id, before_record)
  values (auth.uid(), tg_op, tg_table_name, old.id::text, to_jsonb(old));
  return old;
end;
$$;

revoke execute on function public.audit_menu_item_delete() from public;
create trigger track_menu_item_delete after delete on public.menu_items
  for each row execute function public.audit_menu_item_delete();

commit;
