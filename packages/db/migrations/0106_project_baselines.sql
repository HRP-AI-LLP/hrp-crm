-- 0106: project schedule baselines. A baseline is a saved snapshot of the plan (each task's start,
-- due and estimate at capture time) so a manager can measure schedule variance — how far the live
-- plan has slipped from what was committed. Parity with MS Project / Primavera baselines.
create table project_baselines (
  id           uuid primary key default app.uuidv7(),
  tenant_id    uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id   uuid not null,
  name         text not null check (length(name) between 1 and 120),
  note         text check (length(note) <= 2000),
  captured_by  uuid default app.current_user_id(),
  captured_at  timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade
);

-- one row per task as it stood when the baseline was captured. task_id is NOT a foreign key on
-- purpose: a task later deleted still shows in the baseline (as "removed"), and name is copied so the
-- snapshot reads correctly even after renames.
create table project_baseline_tasks (
  id             uuid primary key default app.uuidv7(),
  tenant_id      uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  baseline_id    uuid not null,
  task_id        uuid not null,
  name           text not null,
  start_date     date,
  due_date       date,
  estimate_hours numeric(10, 2),
  foreign key (tenant_id, baseline_id) references project_baselines (tenant_id, id) on delete cascade
);
create index project_baseline_tasks_baseline on project_baseline_tasks (tenant_id, baseline_id);

alter table project_baselines enable row level security;
alter table project_baselines force row level security;
alter table project_baseline_tasks enable row level security;
alter table project_baseline_tasks force row level security;
create policy tenant_isolation on project_baselines as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
create policy tenant_isolation on project_baseline_tasks as permissive for all to public
  using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
grant select, insert, update, delete on project_baselines, project_baseline_tasks to synapse_app;
