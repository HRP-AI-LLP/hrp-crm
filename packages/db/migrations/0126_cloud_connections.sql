-- Cloud connections for AI delivery: per-project (or tenant-wide) credentials for a cloud provider
-- (AWS, Azure, GCP, Cloudflare, Neon, Oracle, …). The secret part is encrypted with
-- DATA_ENCRYPTION_KEY (AES-256-GCM, tenant bound as AAD); only non-secret meta is stored in clear.
-- Provisioning steps read these to generate IaC and, behind an explicit approve gate, apply it.
create table cloud_connections (
  id             uuid primary key default app.uuidv7(),
  tenant_id      uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id     uuid,                                  -- null = available to the whole workspace
  provider       text not null check (length(provider) between 1 and 40),
  label          text not null check (length(label) between 1 and 80),
  auth_enc       text,                                  -- encrypted JSON of the secret credential fields
  meta           jsonb not null default '{}'::jsonb,    -- non-secret: region, account id (masked), etc.
  status         text not null default 'configured' check (status in ('configured', 'ok', 'error')),
  status_note    text check (length(status_note) <= 1000),
  last_checked_at timestamptz,
  created_by     uuid default app.current_user_id(),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index cloud_connections_scope on cloud_connections (tenant_id, project_id);

do $$
begin
  execute 'alter table cloud_connections enable row level security';
  execute 'alter table cloud_connections force row level security';
  execute $p$create policy tenant_isolation on cloud_connections as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on cloud_connections to synapse_app';
end
$$;
