-- Live-billing credentials entered from Settings → Usage & costs (platform-level, single row).
-- Tokens are stored encrypted (AES-256-GCM via DATA_ENCRYPTION_KEY) inside `data`; account/project
-- ids are not secret and sit in clear. Read via db.platform, like usage_prices.
create table usage_live_config (
  id          smallint primary key default 1 check (id = 1),
  data        jsonb not null default '{}',
  updated_by  uuid,
  updated_at  timestamptz not null default now()
);

grant select, insert, update, delete on usage_live_config to synapse_app;
