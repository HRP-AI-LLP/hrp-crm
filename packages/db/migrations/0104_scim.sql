-- 0104: SCIM 2.0 provisioning. An IdP (Entra/Okta/…) calls /scim/v2 with a bearer token to create,
-- update and deactivate users automatically. One config (one token) per workspace.
create table scim_config (
  tenant_id       uuid primary key references tenants (id) on delete cascade,
  token_hash      text,
  enabled         boolean not null default false,
  default_role_id uuid,
  created_at      timestamptz not null default now(),
  foreign key (tenant_id, default_role_id) references roles (tenant_id, id) on delete set null
);
alter table scim_config enable row level security;
alter table scim_config force row level security;
create policy tenant_isolation on scim_config as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on scim_config to synapse_app;

-- stable external id from the IdP, so updates/deletes match the same user even if the email changes
alter table users add column if not exists scim_external_id text;
create unique index users_scim_external on users (tenant_id, scim_external_id) where scim_external_id is not null;
