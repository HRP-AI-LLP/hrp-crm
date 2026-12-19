-- In-server AI coding agent: pulls the project's repository through the GitHub App, proposes file
-- changes from a prompt, keeps them for the person to review as diffs, and on approval commits them
-- to a new branch and opens a pull request. The repository snapshot is held only for the life of a
-- session (the changed files' before/after); nothing of the repo is stored permanently. Runs
-- alongside the external coding agent (Claude Code / Codex over MCP) — it does not replace it.

create table ai_code_sessions (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id    uuid not null,
  user_id       uuid not null default app.current_user_id(),
  repo          text not null,
  branch        text not null,
  base_sha      text,
  prompt        text not null check (length(prompt) <= 8000),
  status        text not null default 'proposed'
                  check (status in ('proposing', 'proposed', 'committing', 'committed', 'failed', 'discarded')),
  summary       text,
  note          text check (length(note) <= 2000),
  pr_url        text,
  pr_number     integer,
  commit_sha    text,
  work_branch   text,
  committed_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);
create index ai_code_sessions_scope on ai_code_sessions (tenant_id, project_id, created_at desc);

create table ai_code_changes (
  id            uuid primary key default app.uuidv7(),
  tenant_id     uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  session_id    uuid not null,
  path          text not null,
  action        text not null check (action in ('edit', 'add', 'delete')),
  old_content   text,
  new_content   text,
  created_at    timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, session_id) references ai_code_sessions (tenant_id, id) on delete cascade
);
create index ai_code_changes_session on ai_code_changes (tenant_id, session_id);

do $$
declare tbl text;
begin
  foreach tbl in array array['ai_code_sessions', 'ai_code_changes'] loop
    execute format('alter table %I enable row level security', tbl);
    execute format('alter table %I force row level security', tbl);
    execute format($p$create policy tenant_isolation on %I as permissive for all to public
      using (tenant_id = (select app.current_tenant_id()))
      with check (tenant_id = (select app.current_tenant_id()))$p$, tbl);
    execute format('grant select, insert, update, delete on %I to synapse_app', tbl);
  end loop;
end
$$;
