-- Jenkins-style CI/CD: named environments and pipeline runs with per-stage status + logs. Stages
-- (build → test → scan → review → deploy, configurable per project on projects.custom.pipelineStages)
-- report their status into a run; SanchalanOS shows the pipeline on any deploy.
create table deploy_environments (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id  uuid not null,
  key         text not null check (key ~ '^[a-z][a-z0-9_-]{0,39}$'),
  name        text not null check (length(name) between 1 and 60),
  url         text,
  protected   boolean not null default false,             -- deploys here need a manager to approve
  position    integer not null default 100,
  config      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now(),
  unique (tenant_id, project_id, key),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

create table pipeline_runs (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id    uuid not null,
  environment   text,
  trigger       text not null default 'manual' check (trigger in ('manual', 'submission', 'deploy', 'schedule')),
  ref           text,
  commit_sha    text,
  status        text not null default 'running' check (status in ('running', 'success', 'failed', 'cancelled')),
  stages        jsonb not null default '[]'::jsonb,        -- [{name, status, startedAt, finishedAt, log}]
  created_by    uuid default app.current_user_id(),
  created_at    timestamptz not null default now(),
  finished_at   timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index pipeline_runs_project on pipeline_runs (tenant_id, project_id, created_at desc);

do $$
begin
  execute 'alter table deploy_environments enable row level security';
  execute 'alter table deploy_environments force row level security';
  execute $p$create policy tenant_isolation on deploy_environments as permissive for all to public using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on deploy_environments to synapse_app';
  execute 'alter table pipeline_runs enable row level security';
  execute 'alter table pipeline_runs force row level security';
  execute $p$create policy tenant_isolation on pipeline_runs as permissive for all to public using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on pipeline_runs to synapse_app';
end
$$;
