-- The project requirements register: one deduplicated, status-tracked, traceable list of requirements
-- per project, accumulated from the calls (and later documents) that voiced them. This is the source
-- of truth the AI-delivery agents build from and the auditable trail from a client's words to the work.
create table project_requirements (
  id                 uuid primary key default app.uuidv7(),
  tenant_id          uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id         uuid not null,
  ref                text,                                   -- human handle, e.g. REQ-12, assigned per project
  text               text not null check (length(text) between 1 and 4000),
  area               text,
  priority           text not null default 'should' check (priority in ('must', 'should', 'could')),
  status             text not null default 'open' check (status in ('open', 'confirmed', 'changed', 'dropped', 'delivered')),
  -- provenance of where this requirement was first captured
  source_kind        text check (source_kind in ('call', 'document', 'manual')),
  source_event_id    uuid,
  source_document_id uuid,
  source_quote       text,
  -- dedup + traceability bookkeeping
  norm               text not null,                          -- normalised text, unique per project
  seen_count         integer not null default 1,
  seen_event_ids     uuid[] not null default '{}',           -- every call that raised this requirement
  last_seen_at       timestamptz not null default now(),
  created_by         uuid default app.current_user_id(),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, source_event_id) references events (tenant_id, id) on delete set null (source_event_id)
);
create index project_requirements_project on project_requirements (tenant_id, project_id, status, priority);
create unique index project_requirements_norm on project_requirements (tenant_id, project_id, norm);

alter table project_requirements enable row level security;
alter table project_requirements force row level security;
create policy tenant_isolation on project_requirements as permissive for all to public
  using (tenant_id = (select app.current_tenant_id()))
  with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on project_requirements to synapse_app;

create trigger project_requirements_touch before update on project_requirements for each row execute function app.touch_row();
