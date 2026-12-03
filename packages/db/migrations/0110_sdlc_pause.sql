-- A runaway guardrail no longer cancels an AI-delivery run outright; it pauses and asks the user to
-- Stop, or Continue (accepting the current version and evaluation and carrying the delivery forward).
-- 'paused' is a resumable state; clock_reset_at restarts the run's time budget when the user continues.
alter table sdlc_runs drop constraint if exists sdlc_runs_status_check;
alter table sdlc_runs add constraint sdlc_runs_status_check
  check (status in ('planning', 'awaiting_plan', 'running', 'awaiting_review', 'paused', 'done', 'failed', 'cancelled'));
alter table sdlc_runs add column if not exists clock_reset_at timestamptz;
