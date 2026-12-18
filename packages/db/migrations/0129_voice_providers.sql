-- Configurable voice models for Parth / the assistant: text-to-speech (tts) and speech-to-text (stt)
-- providers, each a separate account/key so several can be tried in priority order as fallback.
-- Secret keys are encrypted with DATA_ENCRYPTION_KEY (AES-256-GCM, tenant bound as AAD); the browser
-- Web Speech API remains the free client-side fallback when none is configured or all fail.
create table voice_providers (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  kind        text not null check (kind in ('tts', 'stt')),
  provider    text not null check (length(provider) between 1 and 40),
  label       text not null check (length(label) between 1 and 80),
  auth_enc    text,                                 -- encrypted JSON of the secret credential fields
  meta        jsonb not null default '{}'::jsonb,   -- non-secret: model, voice, region, language, base_url
  priority    int not null default 100,             -- lower is tried first
  enabled     boolean not null default true,
  status      text not null default 'configured' check (status in ('configured', 'ok', 'error')),
  status_note text check (length(status_note) <= 1000),
  created_by  uuid default app.current_user_id(),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, id)
);
create index voice_providers_order on voice_providers (tenant_id, kind, enabled, priority, created_at);

do $$
begin
  execute 'alter table voice_providers enable row level security';
  execute 'alter table voice_providers force row level security';
  execute $p$create policy tenant_isolation on voice_providers as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on voice_providers to synapse_app';
end
$$;
