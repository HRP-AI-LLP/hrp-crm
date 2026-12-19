-- IT-project membership roles: a member now carries a job-title role (title), mapped to one of the
-- three access levels in project_members.role (manager/member/viewer). Admins can add custom roles.
alter table project_members add column if not exists title text;

create table project_role_catalog (
  tenant_id  uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  key        text not null check (length(key) between 1 and 60),
  label      text not null check (length(label) between 1 and 80),
  level      text not null check (level in ('manager', 'member', 'viewer')),
  position   integer not null default 100,
  created_by uuid default app.current_user_id(),
  created_at timestamptz not null default now(),
  primary key (tenant_id, key)
);
do $$
begin
  execute 'alter table project_role_catalog enable row level security';
  execute 'alter table project_role_catalog force row level security';
  execute $p$create policy tenant_isolation on project_role_catalog as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on project_role_catalog to synapse_app';
end
$$;
