-- 0102: per-entity invoice numbering. Each non-primary legal entity needs its own gap-free invoice
-- series under its own GSTIN, so it carries its own prefix; the counter is then keyed per entity.
alter table entities add column if not exists invoice_prefix text check (invoice_prefix is null or invoice_prefix ~ '^[A-Za-z0-9-]{1,5}$');
