-- Client sign-off on work items: staff can mark any item (at any level) as needing the client's
-- approval before work starts. The client reviews/edits/approves (or requests changes) in the portal.
alter table project_tasks
  add column if not exists signoff_status       text check (signoff_status in ('pending', 'approved', 'changes')),
  add column if not exists signoff_requested_at timestamptz,
  add column if not exists signoff_requested_by uuid,
  add column if not exists signoff_actor        text,          -- client portal user who approved / requested changes (display name)
  add column if not exists signoff_at           timestamptz,
  add column if not exists signoff_note         text;

-- find items awaiting sign-off quickly (per project / per tenant)
create index if not exists project_tasks_signoff on project_tasks (tenant_id, project_id)
  where signoff_status in ('pending', 'changes');
