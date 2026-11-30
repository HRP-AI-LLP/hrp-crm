-- 0098: cost centres (accounting dimensions).
--
-- A second posting dimension alongside project_id, so a workspace can segment its P&L by
-- department / branch / cost centre independently of the project a line belongs to. The
-- dimension lives on journal_lines (the reporting truth); manual journals tag it per line,
-- and documents (expenses, bills, invoices) will carry it in a later increment.

create table cost_centers (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  code        text not null check (length(code) between 1 and 40),
  name        text not null check (length(name) between 1 and 160),
  parent_id   uuid,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, code),
  foreign key (tenant_id, parent_id) references cost_centers (tenant_id, id) on delete set null
);

alter table cost_centers enable row level security;
alter table cost_centers force row level security;
create policy tenant_isolation on cost_centers as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on cost_centers to synapse_app;

-- the dimension on each posting line
alter table journal_lines add column if not exists cost_center_id uuid;
alter table journal_lines
  add constraint journal_lines_cost_center_fk foreign key (tenant_id, cost_center_id) references cost_centers (tenant_id, id) on delete set null;
create index journal_lines_cost_center on journal_lines (tenant_id, cost_center_id, entry_date) where posted and cost_center_id is not null;
