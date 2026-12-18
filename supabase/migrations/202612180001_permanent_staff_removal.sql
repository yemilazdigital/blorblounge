begin;

alter table public.staff_profiles
  add column permanent_removal jsonb,
  add column permanently_deleted_at timestamptz,
  add constraint staff_permanent_removal_archived check (
    (permanent_removal is null or (status='archived' and not deputy_administrator))
    and (permanently_deleted_at is null or permanent_removal is not null)
  );

-- Retain the profile ID for historical foreign keys. The Auth account is
-- irreversibly deleted by the server using Supabase's soft-delete operation.
create function public.guard_permanently_removed_staff() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.permanent_removal is not null and (
    new.status is distinct from old.status or new.role is distinct from old.role
    or new.name is distinct from old.name or new.secondary_role is distinct from old.secondary_role
    or new.deputy_administrator is distinct from old.deputy_administrator
    or new.deputy_workspace_role is distinct from old.deputy_workspace_role
    or new.permanent_removal is distinct from old.permanent_removal
  ) then raise exception 'This staff account is permanently removed and cannot be reinstated.'; end if;
  return new;
end;
$$;
create trigger guard_permanently_removed_staff before update on public.staff_profiles
for each row execute function public.guard_permanently_removed_staff();

create function public.permanent_staff_removal_work(target uuid) returns jsonb
language sql stable set search_path = '' as $$
  select public.staff_removal_work(target) || jsonb_build_object(
    'sales',coalesce((select jsonb_agg(s.id order by s.id) from public.sales s
      where s.recorded_by=target or exists(select 1 from public.waitresses w where w.id=s.waitress_id and w.staff_id=target)),'[]'::jsonb),
    'sales_cashier_needed',exists(select 1 from public.sales s where s.recorded_by=target),
    'sales_waitstaff_needed',exists(select 1 from public.sales s join public.waitresses w on w.id=s.waitress_id where w.staff_id=target),
    'removal',(select p.permanent_removal from public.staff_profiles p where p.id=target)
  )
$$;

create function public.preview_permanent_staff_removal(target uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.require_staff_removal(target);
  if not exists(select 1 from public.staff_profiles where id=target and status='archived' and permanently_deleted_at is null) then
    raise exception 'Choose an archived staff account.';
  end if;
  return public.permanent_staff_removal_work(target);
end;
$$;

-- Transaction changes and the irreversible account lock commit together.
-- If the later Auth request fails, retrying this operation cannot repeat sales changes.
create function public.prepare_permanent_staff_removal(target uuid, handling text, recipient uuid,
  confirmed_name text, reviewed jsonb) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  person public.staff_profiles%rowtype;
  replacement public.staff_profiles%rowtype;
  work jsonb;
  sale_keys uuid[];
  draft_orders bigint[];
  old_roster bigint;
  new_roster bigint;
  sale_day date;
begin
  perform public.require_staff_removal(target);
  if handling is null or handling not in ('keep','transfer','clear') then
    raise exception 'Choose what to do with sales and unfinished work.';
  end if;
  if handling='transfer' and (recipient is null or recipient=target) then
    raise exception 'Choose another active staff member.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bilorb.pending-sales.capacity',0));
  perform 1 from public.staff_profiles where id in (target,recipient,auth.uid()) order by id for update;
  perform public.require_staff_removal(target);
  select * into person from public.staff_profiles where id=target;
  if person.status <> 'archived' then raise exception 'Archive the account before permanently deleting it.'; end if;
  if lower(trim(coalesce(confirmed_name,'')))<>lower(trim(person.name)) then
    raise exception 'Type the staff member''s name to confirm.';
  end if;
  if person.permanently_deleted_at is not null then return false; end if;
  if person.permanent_removal is not null then
    if person.permanent_removal is distinct from jsonb_build_object('handling',handling,'recipient',case when handling='transfer' then recipient end) then
      raise exception 'Retry the previously selected permanent deletion option.';
    end if;
    return true;
  end if;

  work := public.permanent_staff_removal_work(target);
  select array(select value::uuid from jsonb_array_elements_text(work->'sales')) into sale_keys;
  perform 1 from public.sales where id=any(sale_keys) order by id for update;
  if work is distinct from reviewed or work is distinct from public.permanent_staff_removal_work(target) then
    raise exception 'The staff member''s transactions changed. Refresh the preview before continuing.';
  end if;
  select id into old_roster from public.waitresses where staff_id=target;

  if handling='transfer' then
    select * into replacement from public.staff_profiles where id=recipient and status='active';
    if not found then raise exception 'Choose an active staff member.'; end if;
    if (work->>'sales_cashier_needed')::boolean and not ('cashier'=any(public.staff_workspace_roles(replacement))) then
      raise exception 'The recipient needs the Cashier role for these sales.';
    end if;
    if (work->>'sales_waitstaff_needed')::boolean then
      select id into new_roster from public.waitresses where staff_id=recipient and active;
      if not found or not ('server'=any(public.staff_workspace_roles(replacement))) then
        raise exception 'The recipient needs an active Waitstaff role for these sales.';
      end if;
    end if;
  end if;

  -- The existing handoff routine handles pending capacity, role, shift,
  -- version checks and notifications. A retry uses the immutable account lock.
  perform public.remove_staff_account(target,handling,recipient,confirmed_name,
    work - array['sales','sales_cashier_needed','sales_waitstaff_needed','removal']);

  if handling in ('transfer','clear') then
    -- Honor business-day sign-off and the existing stock reversal triggers.
    for sale_day in select distinct s.sale_date from public.sales s where s.id=any(sale_keys) order by s.sale_date loop
      perform public.require_open_business_day(sale_day);
    end loop;
  end if;

  if handling='transfer' then
    update public.sales s set
      recorded_by=case when s.recorded_by=target then recipient else s.recorded_by end,
      waitress_id=case when s.waitress_id=old_roster then new_roster else s.waitress_id end
    where s.id=any(sale_keys);
  elsif handling='clear' then
    -- A cleared finalized sale is reversed first so stock is restored exactly once.
    -- Remove its item/receipt records, detaching the stock ledger snapshots.
    select array(select distinct d.service_order_id from public.pending_sales d
      where d.service_order_id is not null and (d.sale_id=any(sale_keys) or (d.status='cancelled' and
        (d.cashier_id=target or d.booked_by=target or d.waitress_id=old_roster)))) into draft_orders;
    update public.table_orders o set status='cancelled',handled_by=auth.uid(),handled_at=now(),service_version=service_version+1
      where o.status<>'cancelled' and (o.id=any(draft_orders) or (o.taken_by=target and o.status='served'))
        and not exists(select 1 from public.pending_sales d where d.service_order_id=o.id
          and d.status<>'cancelled' and (d.sale_id is null or not (d.sale_id=any(sale_keys))));
    update public.sales set voided=true where id=any(sale_keys) and not voided;
    delete from public.pending_sales d where d.sale_id=any(sale_keys) or (d.status='cancelled' and
      (d.cashier_id=target or d.booked_by=target or d.waitress_id=old_roster));
    update public.inventory_cost_snapshots set sale_id=null where sale_id=any(sale_keys);
    delete from public.sale_stock_components where sale_id=any(sale_keys);
    delete from public.sale_items where sale_id=any(sale_keys);
    delete from public.sales where id=any(sale_keys);
  end if;

  update public.staff_profiles set permanent_removal=jsonb_build_object(
    'handling',handling,'recipient',case when handling='transfer' then recipient end)
    where id=target;
  delete from public.staff_payment_accounts where staff_id=target;
  insert into public.audit_log(actor,action,entity,record_id,before_record,after_record)
  values(auth.uid(),'PERMANENT STAFF REMOVAL','staff_profiles',target::text,work,
    jsonb_build_object('handling',handling,'recipient',case when handling='transfer' then recipient end,
      'auth_deletion','pending','sale_count',cardinality(sale_keys)));
  return true;
end;
$$;

create function public.finish_permanent_staff_removal(target uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if exists(select 1 from auth.users where id=target and deleted_at is null) then
    raise exception 'The authentication account has not been deleted.';
  end if;
  update public.staff_profiles set permanently_deleted_at=coalesce(permanently_deleted_at,now())
    where id=target and permanent_removal is not null and status='archived';
  if not found then raise exception 'Permanent deletion was not prepared.'; end if;
end;
$$;

revoke all on function public.guard_permanently_removed_staff(),
  public.permanent_staff_removal_work(uuid),
  public.preview_permanent_staff_removal(uuid),
  public.prepare_permanent_staff_removal(uuid,text,uuid,text,jsonb),
  public.finish_permanent_staff_removal(uuid) from public,anon,authenticated;
grant execute on function public.preview_permanent_staff_removal(uuid),
  public.prepare_permanent_staff_removal(uuid,text,uuid,text,jsonb) to authenticated;
grant execute on function public.finish_permanent_staff_removal(uuid) to service_role;

commit;
