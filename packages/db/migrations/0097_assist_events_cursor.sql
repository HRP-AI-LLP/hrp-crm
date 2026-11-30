-- 0097: fold explicit signals into the learning roll-up.
--
-- The learning layer already learns from the audit trail (what people do). This lets the nightly
-- roll-up also learn from the explicit signals the UI emits — above all, when a person takes a
-- suggested next action — so the system learns from whether its suggestions are used, not only from
-- raw activity. A cursor keeps that incremental, like the audit cursor.

alter table assist_sweep_state add column if not exists last_event_at timestamptz;
