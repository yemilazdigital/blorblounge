begin;

-- Assign a permanent reference to every sale, including existing records.
alter table public.sales
  add column sale_number bigint generated always as identity,
  add constraint sales_sale_number_unique unique (sale_number);

commit;
