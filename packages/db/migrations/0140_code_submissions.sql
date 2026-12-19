-- Developers submit their changes to SanchalanOS (never pushing to GitHub directly). SanchalanOS
-- stores the submission with full audit, AI-reviews it against the board item, and only after a
-- reviewer with the review.approve capability approves does SanchalanOS apply it to GitHub (branch +
-- commit + PR, optionally auto-merged per project).
create table code_submissions (
  id           uuid primary key default app.uuidv7(),
  tenant_id    uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  project_id   uuid not null,
  repo_id      uuid,
  item_id      uuid,                                       -- the board work item this implements
  user_id      uuid not null default app.current_user_id(),-- the submitter
  title        text not null check (length(title) between 1 and 300),
  message      text,                                       -- what changed / how to verify
  base_ref     text not null default 'main',
  branch       text,                                       -- the branch SanchalanOS will create on apply
  files        jsonb not null default '[]'::jsonb,         -- [{path, content?, deleted?}]
  status       text not null default 'in_review'
    check (status in ('in_review', 'changes_requested', 'approved', 'applied', 'rejected', 'failed')),
  ai_verdict   text check (ai_verdict in ('pass', 'changes', 'fail')),
  ai_review    jsonb,                                      -- { summary, gaps:[{severity,note,path?}], score }
  reviewer_id  uuid,
  review_note  text,
  pr_url       text,
  commit_sha   text,
  merged       boolean not null default false,
  error        text,
  created_at   timestamptz not null default now(),
  reviewed_at  timestamptz,
  applied_at   timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete cascade,
  foreign key (tenant_id, item_id) references project_tasks (tenant_id, id) on delete set null (item_id)
);
create index code_submissions_project on code_submissions (tenant_id, project_id, status, created_at desc);
create index code_submissions_item on code_submissions (tenant_id, item_id);

do $$
begin
  execute 'alter table code_submissions enable row level security';
  execute 'alter table code_submissions force row level security';
  execute $p$create policy tenant_isolation on code_submissions as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on code_submissions to synapse_app';
end
$$;
