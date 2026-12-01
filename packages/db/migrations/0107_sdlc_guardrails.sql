-- 0107: runaway guardrails for AI delivery runs. Two counters per run let the engine stop itself:
--   advances  — how many step executions the run has done (a hard ceiling on total work / AI calls)
--   revisions — how many times a review gate has sent work back (kills an evaluator↔generator loop
--               even if a per-step round counter is reset)
-- Combined with a wall-clock deadline (run age), a run can no longer churn indefinitely.
alter table sdlc_runs add column if not exists advances  int not null default 0;
alter table sdlc_runs add column if not exists revisions int not null default 0;
