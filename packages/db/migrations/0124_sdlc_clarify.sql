-- Clarify-before-writing: on a step the person is kept in the loop for, the agent surfaces its
-- doubts, the person answers and can add their own input, then the agent writes.
alter table sdlc_steps add column if not exists questions  jsonb   not null default '[]';  -- [{id, q, a}]
alter table sdlc_steps add column if not exists user_input text    check (length(user_input) <= 8000);
alter table sdlc_steps add column if not exists clarified  boolean not null default false;

alter table sdlc_steps drop constraint if exists sdlc_steps_status_check;
alter table sdlc_steps add constraint sdlc_steps_status_check
  check (status in ('pending', 'running', 'awaiting_input', 'awaiting_review', 'approved', 'skipped', 'failed'));

alter table sdlc_runs drop constraint if exists sdlc_runs_status_check;
alter table sdlc_runs add constraint sdlc_runs_status_check
  check (status in ('planning', 'awaiting_plan', 'running', 'awaiting_input', 'awaiting_review', 'paused', 'done', 'failed', 'cancelled'));
