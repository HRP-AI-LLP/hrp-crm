-- Customer-portal client features: which documents a client may see, and a client query/feedback
-- channel. Client-created work items reuse project_tasks (no schema needed); this migration adds the
-- two things that do need storage.

-- #7 Documents: a client sees a project document only when staff mark it shared. Default hidden.
alter table project_documents add column client_visible boolean not null default false;
create index project_documents_client on project_documents (tenant_id, project_id) where client_visible;

-- #6 Client queries / feedback / support raised from the portal and answered by staff. One answer per
-- query keeps it simple and "working" end-to-end; the thread can grow later if needed.
create table project_queries (
  id             uuid primary key default app.uuidv7(),
  tenant_id      uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id     uuid not null,
  kind           text not null default 'query' check (kind in ('query', 'feedback', 'support')),
  subject        text not null check (length(subject) between 1 and 200),
  body           text check (length(body) <= 8000),
  rating         integer check (rating between 1 and 5),      -- optional, for feedback
  status         text not null default 'open' check (status in ('open', 'answered', 'closed')),
  answer         text check (length(answer) <= 8000),
  answered_by    uuid,                                        -- staff user who answered
  answered_at    timestamptz,
  portal_user_id uuid,                                        -- client who raised it
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, answered_by) references users (tenant_id, id) on delete set null (answered_by),
  foreign key (tenant_id, portal_user_id) references portal_users (tenant_id, id) on delete set null (portal_user_id)
);
create index project_queries_project on project_queries (tenant_id, project_id, created_at desc);
alter table project_queries enable row level security;
alter table project_queries force row level security;
create policy tenant_isolation on project_queries as permissive for all to public
  using (tenant_id = (select app.current_tenant_id()))
  with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on project_queries to synapse_app;
