-- Local-first AI: let users and the workspace register local inference endpoints
-- (Ollama, self-hosted whisper, vLLM, LocalAI, …) and mark them as local so the
-- router prefers local inference before any cloud key.
alter table tenant_ai_providers add column local boolean not null default false;
alter table user_ai_providers   add column local boolean not null default false;
alter table voice_providers      add column local boolean not null default false;

create index if not exists tenant_ai_providers_local on tenant_ai_providers (tenant_id) where local;
create index if not exists user_ai_providers_local   on user_ai_providers (tenant_id, user_id) where local;
