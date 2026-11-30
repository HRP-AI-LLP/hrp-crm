-- 0103: workforce SSO (OIDC now, SAML columns ready for later). Optional and per-workspace — password
-- + authenticator (TOTP) stays the default, so micro/startup tenants need none of this.
create table sso_connections (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  label         text not null check (length(label) between 1 and 80),
  protocol      text not null default 'oidc' check (protocol in ('oidc', 'saml')),
  -- OIDC
  issuer        text,
  client_id     text,
  client_secret_ciphertext text,
  -- SAML (populated when protocol = 'saml'; wired in a later increment)
  saml_entity_id text,
  saml_sso_url   text,
  saml_cert      text,
  -- behaviour
  enabled         boolean not null default false,
  auto_provision  boolean not null default false,
  default_role_id uuid,
  allowed_domains text[] not null default '{}',
  created_at    timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, default_role_id) references roles (tenant_id, id) on delete set null
);

-- short-lived per-attempt state (CSRF state, OIDC nonce, PKCE verifier); consumed once at callback
create table sso_login_states (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  connection_id uuid not null,
  state         text not null unique,
  nonce         text not null,
  code_verifier text not null,
  redirect_to   text,
  expires_at    timestamptz not null,
  created_at    timestamptz not null default now(),
  foreign key (tenant_id, connection_id) references sso_connections (tenant_id, id) on delete cascade
);
create index sso_login_states_state on sso_login_states (state);

alter table sso_connections enable row level security;
alter table sso_connections force row level security;
alter table sso_login_states enable row level security;
alter table sso_login_states force row level security;
create policy tenant_isolation on sso_connections as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
create policy tenant_isolation on sso_login_states as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on sso_connections, sso_login_states to synapse_app;
