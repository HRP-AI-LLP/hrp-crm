-- 0101: customer self-service portal — external logins, scoped to one customer account.
--
-- A portal user is NOT a staff user: it signs in on a separate audience and only ever sees the one
-- customer account it is attached to. Staff create/invite portal users from the account; the portal
-- API filters every query by portal_users.account_id, so a customer can never reach another's data.

create table portal_users (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  account_id    uuid not null,
  email         text not null check (length(email) between 3 and 254),
  full_name     text check (length(full_name) <= 160),
  password_hash text,
  status        text not null default 'active' check (status in ('invited', 'active', 'disabled')),
  failed_logins int not null default 0,
  locked_until  timestamptz,
  last_login_at timestamptz,
  created_by    uuid default app.current_user_id(),
  created_at    timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, account_id) references accounts (tenant_id, id) on delete cascade
);
create index portal_users_account on portal_users (tenant_id, account_id);
-- one portal login per email per workspace (expression uniqueness needs an index, not a constraint)
create unique index portal_users_email on portal_users (tenant_id, lower(email));

create table portal_sessions (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  portal_user_id uuid not null,
  refresh_hash  text not null unique,
  expires_at    timestamptz not null,
  revoked_at    timestamptz,
  user_agent    text,
  ip            text,
  created_at    timestamptz not null default now(),
  foreign key (tenant_id, portal_user_id) references portal_users (tenant_id, id) on delete cascade
);
create index portal_sessions_user on portal_sessions (tenant_id, portal_user_id);

-- one-time tokens for the invite / password-reset email (only the hash is stored)
create table portal_tokens (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  portal_user_id uuid not null,
  token_hash    text not null,
  kind          text not null check (kind in ('invite', 'reset')),
  expires_at    timestamptz not null,
  used_at       timestamptz,
  created_at    timestamptz not null default now(),
  foreign key (tenant_id, portal_user_id) references portal_users (tenant_id, id) on delete cascade
);
create index portal_tokens_lookup on portal_tokens (tenant_id, token_hash) where used_at is null;

alter table portal_users enable row level security;
alter table portal_users force row level security;
alter table portal_sessions enable row level security;
alter table portal_sessions force row level security;
alter table portal_tokens enable row level security;
alter table portal_tokens force row level security;

create policy tenant_isolation on portal_users as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
create policy tenant_isolation on portal_sessions as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
create policy tenant_isolation on portal_tokens as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on portal_users, portal_sessions, portal_tokens to synapse_app;
