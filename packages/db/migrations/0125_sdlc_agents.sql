-- Per-project custom agents for AI delivery: a saved persona (name, what it does, voice/instructions)
-- that can be chosen for any step, alongside the built-in specialists.
create table sdlc_agents (
  id         uuid primary key default app.uuidv7(),
  tenant_id  uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id uuid not null,
  key        text not null check (length(key) between 1 and 40),
  name       text not null check (length(name) between 1 and 60),
  does       text check (length(does) <= 400),
  voice      text not null check (length(voice) between 1 and 2000),
  created_by uuid default app.current_user_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, project_id, key),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

do $$
begin
  execute 'alter table sdlc_agents enable row level security';
  execute 'alter table sdlc_agents force row level security';
  execute $p$create policy tenant_isolation on sdlc_agents as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on sdlc_agents to synapse_app';
end
$$;
