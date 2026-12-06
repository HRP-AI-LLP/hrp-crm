-- 0111: client access to projects through the customer portal.
--
-- A portal user is an EXTERNAL, account-scoped login (see 0101). This lets staff grant a portal user
-- access to one or more of that account's CLIENT projects (project_kind = 'client'), each with a role:
--   client_admin        — manage the project's client members + full (scoped-write) access
--   client_collaborator — create / edit work, comment, log their own time
--   client_viewer       — read-only
-- Every portal query still filters by the portal user's own account_id, and a project is only ever
-- reachable here when it belongs to that same account, so a client can never see another's data.
--
-- Also adds optional, self-service TOTP for portal users (the client turns an authenticator on/off
-- themselves; it is never forced).

create table if not exists portal_project_members (
  id             uuid primary key default app.uuidv7(),
  tenant_id      uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id     uuid not null,
  portal_user_id uuid not null,
  role           text not null default 'client_viewer' check (role in ('client_admin', 'client_collaborator', 'client_viewer')),
  created_by     uuid default app.current_user_id(),
  created_at     timestamptz not null default now(),
  unique (tenant_id, project_id, portal_user_id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, portal_user_id) references portal_users (tenant_id, id) on delete cascade
);
create index if not exists portal_project_members_project on portal_project_members (tenant_id, project_id);
create index if not exists portal_project_members_user on portal_project_members (tenant_id, portal_user_id);

alter table portal_project_members enable row level security;
alter table portal_project_members force row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'portal_project_members' and policyname = 'tenant_isolation') then
    create policy tenant_isolation on portal_project_members as permissive for all to public
      using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
  end if;
end $$;
grant select, insert, update, delete on portal_project_members to synapse_app;

-- self-service TOTP for portal users (optional; client decides at signup and can toggle anytime)
alter table portal_users add column if not exists totp_secret text;
alter table portal_users add column if not exists totp_enabled boolean not null default false;
