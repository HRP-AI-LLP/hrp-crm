-- 0100: assign documents to a legal entity (multi-entity, continues 0099).
--
-- An invoice or bill can belong to one of the workspace's entities; its ledger postings then carry
-- that entity (null = the primary entity, so nothing to backfill). This is what makes the per-entity
-- columns of the consolidated P&L accurate, and — together with the entity party links from 0099 —
-- lets consolidation eliminate inter-company revenue and purchases.

alter table invoices add column if not exists entity_id uuid;
alter table invoices
  add constraint invoices_entity_fk foreign key (tenant_id, entity_id) references entities (tenant_id, id) on delete set null;
create index if not exists invoices_entity on invoices (tenant_id, entity_id) where deleted_at is null;

alter table bills add column if not exists entity_id uuid;
alter table bills
  add constraint bills_entity_fk foreign key (tenant_id, entity_id) references entities (tenant_id, id) on delete set null;
create index if not exists bills_entity on bills (tenant_id, entity_id) where deleted_at is null;
