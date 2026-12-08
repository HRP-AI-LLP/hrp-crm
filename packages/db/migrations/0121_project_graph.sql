-- GraphRAG: a lightweight project knowledge graph. Nodes are the things a project is made of
-- (requirements, modules/areas, decisions, stakeholders, risks, calls) and edges are how they connect
-- (a requirement raised_in a call, belongs_to a module; a decision made_in a call; a stakeholder in a
-- call). Extracted from call analyses. Retrieval can then traverse relations — a module to its
-- requirements, their source calls and the decisions around them — not just match similar text.
create table project_graph_nodes (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id  uuid not null,
  kind        text not null check (kind in ('requirement', 'module', 'decision', 'stakeholder', 'risk', 'call')),
  label       text not null check (length(label) between 1 and 2000),
  ref         text,                                   -- external id when the node mirrors a row (event id, requirement id…)
  norm        text not null,                          -- dedup key within (project, kind)
  attrs       jsonb not null default '{}',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, project_id, kind, norm),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index project_graph_nodes_project on project_graph_nodes (tenant_id, project_id, kind);

create table project_graph_edges (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id  uuid not null,
  src_id      uuid not null,
  rel         text not null check (rel in ('raised_in', 'made_in', 'belongs_to', 'in_call', 'relates_to', 'depends_on', 'addresses')),
  dst_id      uuid not null,
  created_at  timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, project_id, src_id, rel, dst_id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, src_id) references project_graph_nodes (tenant_id, id) on delete cascade,
  foreign key (tenant_id, dst_id) references project_graph_nodes (tenant_id, id) on delete cascade
);
create index project_graph_edges_src on project_graph_edges (tenant_id, src_id);
create index project_graph_edges_dst on project_graph_edges (tenant_id, dst_id);

do $$
declare t text;
begin
  foreach t in array array['project_graph_nodes', 'project_graph_edges'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I as permissive for all to public
      using (tenant_id = (select app.current_tenant_id()))
      with check (tenant_id = (select app.current_tenant_id()))$p$, t);
    execute format('grant select, insert, update, delete on %I to synapse_app', t);
  end loop;
end
$$;

create trigger project_graph_nodes_touch before update on project_graph_nodes for each row execute function app.touch_row();
