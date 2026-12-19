-- Per-project deploy pipeline for the AI delivery / coding agent: which CI the agent drives to build
-- and publish (GitHub Actions + fastlane by default, or Codemagic), and the hosted Flutter-web
-- preview URL once a preview build has run. Store credentials live in cloud_connections, not here.
create table deploy_settings (
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id  uuid not null,
  pipeline    text not null default 'github_actions' check (pipeline in ('github_actions', 'codemagic')),
  preview_url text,
  pages_project text,                       -- Cloudflare Pages project the web preview deploys to
  updated_by  uuid default app.current_user_id(),
  updated_at  timestamptz not null default now(),
  primary key (tenant_id, project_id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
do $$
begin
  execute 'alter table deploy_settings enable row level security';
  execute 'alter table deploy_settings force row level security';
  execute $p$create policy tenant_isolation on deploy_settings as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on deploy_settings to synapse_app';
end
$$;
