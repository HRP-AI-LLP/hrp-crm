-- Project knowledge index for retrieval (RAG): calls, client documents and delivery artifacts chunked
-- so the AI-delivery agents retrieve the most relevant slices per step instead of being handed truncated
-- blobs. Semantic search runs through Cloudflare Vectorize (namespaced per project) when configured; the
-- stored tsvector gives a full-text fallback that always works. One knowledge row per source.
create table project_knowledge (
  id           uuid primary key default app.uuidv7(),
  tenant_id    uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id   uuid not null,
  kind         text not null check (kind in ('call', 'document', 'artifact')),
  source_id    uuid not null,
  title        text not null,
  chunk_count  integer not null default 0,
  indexed_at   timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, source_id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index project_knowledge_project on project_knowledge (tenant_id, project_id, kind);

create table project_knowledge_chunks (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id    uuid not null,
  knowledge_id  uuid not null,
  idx           integer not null,
  content       text not null,
  -- 2-arg to_tsvector with a constant config is IMMUTABLE, so it may back a generated column
  tsv           tsvector generated always as (to_tsvector('english', content)) stored,
  created_at    timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, knowledge_id) references project_knowledge (tenant_id, id) on delete cascade
);
create index project_knowledge_chunks_tsv on project_knowledge_chunks using gin (tsv);
create index project_knowledge_chunks_proj on project_knowledge_chunks (tenant_id, project_id);

do $$
declare t text;
begin
  foreach t in array array['project_knowledge', 'project_knowledge_chunks'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I as permissive for all to public
      using (tenant_id = (select app.current_tenant_id()))
      with check (tenant_id = (select app.current_tenant_id()))$p$, t);
    execute format('grant select, insert, update, delete on %I to synapse_app', t);
  end loop;
end
$$;
