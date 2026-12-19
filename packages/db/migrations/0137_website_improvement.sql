-- "Website — continuous improvement" project category: a project that points at a live site and a
-- repo, analysed on demand for SEO / performance / content & trends / accessibility & best practices
-- / how well it showcases our offerings. Findings become improvement work items that a local agent
-- (via the Sanchalan MCP), the in-server coder, or SanchalanAI implements.

-- 1) make 'website' a real project category
alter table projects drop constraint if exists projects_project_type_check;
alter table projects add constraint projects_project_type_check
  check (project_type in ('development', 'implementation', 'support_amc', 'consulting', 'website', 'other'));

-- 2) per-project website config: { urls: [..], defaultImplementer, dimensions: [..] }
alter table projects add column if not exists website jsonb;

-- 3) one row per analysis run
create table website_audits (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id  uuid not null,
  url         text not null,
  status      text not null default 'done' check (status in ('running', 'done', 'failed')),
  scores      jsonb not null default '{}'::jsonb,          -- { seo: 72, performance: 60, … }
  summary     text,
  error       text,
  dimensions  jsonb not null default '[]'::jsonb,          -- dimensions analysed this run
  created_by  uuid default app.current_user_id(),
  created_at  timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index website_audits_project on website_audits (tenant_id, project_id, created_at desc);

-- 4) individual findings; a finding may be promoted into one improvement work item
create table website_findings (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  audit_id      uuid not null,
  project_id    uuid not null,
  dimension     text not null,                             -- seo | performance | content | accessibility | offerings
  severity      text not null default 'medium' check (severity in ('low', 'medium', 'high', 'critical')),
  title         text not null check (length(title) between 1 and 300),
  detail        text,
  recommendation text,
  effort        text check (effort in ('xs', 's', 'm', 'l', 'xl')),
  status        text not null default 'open' check (status in ('open', 'planned', 'dismissed')),
  work_item_id  uuid,                                      -- the improvement item created from it
  created_at    timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, audit_id) references website_audits (tenant_id, id) on delete cascade,
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, work_item_id) references project_tasks (tenant_id, id) on delete set null (work_item_id)
);
create index website_findings_audit on website_findings (tenant_id, audit_id, severity);
create index website_findings_project on website_findings (tenant_id, project_id, status);

do $$
begin
  execute 'alter table website_audits enable row level security';
  execute 'alter table website_audits force row level security';
  execute $p$create policy tenant_isolation on website_audits as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on website_audits to synapse_app';

  execute 'alter table website_findings enable row level security';
  execute 'alter table website_findings force row level security';
  execute $p$create policy tenant_isolation on website_findings as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on website_findings to synapse_app';
end
$$;
