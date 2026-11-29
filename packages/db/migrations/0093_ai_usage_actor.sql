-- Per-person AI usage: record who made each AI call so admins can see token use per user and cap it.
alter table ai_usage add column if not exists actor_id uuid;
create index if not exists ai_usage_actor on ai_usage (tenant_id, actor_id, created_at desc);
