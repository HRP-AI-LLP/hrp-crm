-- Code quality gates & security scanners. Admins / owners / managers define coding standards and a
-- quality gate per project, and connect third-party scanners (SonarQube, Checkmarx, Black Duck,
-- Snyk, Semgrep, …). The gate must pass before a submission can be approved and pushed. Gate rules
-- (standards, thresholds) live on projects.custom.codeGate; scanner connections live here.
create table code_scanners (
  id           uuid primary key default app.uuidv7(),
  tenant_id    uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id   uuid not null,
  provider     text not null check (provider in ('sonarqube', 'checkmarx', 'blackduck', 'snyk', 'semgrep', 'codacy', 'coverity', 'other')),
  name         text not null check (length(name) between 1 and 80),
  base_url     text,                                       -- server / org URL
  project_key  text,                                       -- the project's key/id in that tool
  secret_ciphertext text,                                  -- API token (optional)
  enabled      boolean not null default true,
  blocking     boolean not null default true,              -- a failing gate blocks approval
  last_status  text not null default 'unknown' check (last_status in ('passed', 'failed', 'error', 'unknown')),
  last_report  jsonb,
  last_at      timestamptz,
  created_by   uuid default app.current_user_id(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index code_scanners_project on code_scanners (tenant_id, project_id);

do $$
begin
  execute 'alter table code_scanners enable row level security';
  execute 'alter table code_scanners force row level security';
  execute $p$create policy tenant_isolation on code_scanners as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on code_scanners to synapse_app';
end
$$;
