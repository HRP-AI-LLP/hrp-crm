-- Per-session AI token budgets: record the sign-in session that made each AI call so a session cap
-- can be enforced (alongside day / week / month caps read from the user's attributes.aiLimits).
alter table ai_usage add column if not exists session_id text;
create index if not exists ai_usage_session on ai_usage (tenant_id, session_id) where session_id is not null;
