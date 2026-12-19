-- Per-user bring-your-own AI keys. A user who has not been granted built-in AI access by an admin
-- can still use AI through their OWN providers configured here (and their own local models, client-
-- side). Keys are encrypted with DATA_ENCRYPTION_KEY (AES-256-GCM, tenant id as AAD), never returned.
create table user_ai_providers (
  id                 uuid primary key default app.uuidv7(),
  tenant_id          uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  user_id            uuid not null default app.current_user_id(),
  provider           text not null check (provider in ('openai', 'anthropic', 'gemini', 'groq', 'openrouter', 'openai_compatible')),
  label              text not null,
  model              text not null check (length(model) between 1 and 120),
  base_url           text check (base_url is null or base_url ~ '^https://'),
  secret_ciphertext  text not null,
  key_hint           text,
  allow_pii          boolean not null default false,
  priority           integer not null default 100,
  is_enabled         boolean not null default true,
  last_used_at       timestamptz,
  last_error         text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (tenant_id, id)
);
create index user_ai_providers_scope on user_ai_providers (tenant_id, user_id, priority);
do $$
begin
  execute 'alter table user_ai_providers enable row level security';
  execute 'alter table user_ai_providers force row level security';
  execute $p$create policy tenant_isolation on user_ai_providers as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on user_ai_providers to synapse_app';
end
$$;
