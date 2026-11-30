-- 0099: legal entities within a workspace (multi-entity accounting + consolidation).
--
-- One workspace can keep the books of several legal entities (e.g. an LLP and a sister Pvt Ltd under
-- the same owners). Each posting line carries the entity it belongs to; a null entity_id means the
-- workspace's primary entity, so all existing postings read as the primary entity with no backfill.
-- Consolidated statements sum across entities; inter-company eliminations are a later increment that
-- uses party_entity_id (which customer/vendor IS another group entity).

create table entities (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  name        text not null check (length(name) between 1 and 160),
  legal_name  text check (length(legal_name) <= 200),
  gstin       text check (gstin is null or gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  pan         text check (pan is null or pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  is_primary  boolean not null default false,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (tenant_id, id)
);
-- exactly one primary entity per workspace
create unique index entities_one_primary on entities (tenant_id) where is_primary;

alter table entities enable row level security;
alter table entities force row level security;
create policy tenant_isolation on entities as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on entities to synapse_app;

-- which entity a posting line belongs to (null = the workspace's primary entity)
alter table journal_lines add column if not exists entity_id uuid;
alter table journal_lines
  add constraint journal_lines_entity_fk foreign key (tenant_id, entity_id) references entities (tenant_id, id) on delete set null;
create index journal_lines_entity on journal_lines (tenant_id, entity_id, entry_date) where posted;

-- a customer/vendor that is itself another group entity — used to eliminate inter-company balances
alter table entities add column if not exists party_account_id uuid;
alter table entities add column if not exists party_vendor_id uuid;
