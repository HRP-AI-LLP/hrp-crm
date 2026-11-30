-- 0096: unified learning layer ("Assist").
--
-- A progressive, workspace-wide memory of what people do, so the app can suggest the next best
-- action, record or value in any module. It learns mostly from the audit trail (every create/update/
-- delete is already recorded there), plus explicit signals the UI sends (a suggestion accepted or
-- dismissed, a report run, a record opened). Nothing here stores secrets — the audit trail already
-- redacts them, and only field names and short categorical values are kept.
--
--   * assist_events      raw signals the UI emits (accept / dismiss / open / run / custom actions)
--   * assist_patterns    the learned memory: per workspace and per person, rolled up and recency-weighted
--   * assist_sweep_state a cursor per workspace so the roll-up is incremental (progressive, not re-done)
--   * assist_prefs       per-person opt-out

create table assist_events (
  id          uuid primary key default app.uuidv7(),
  tenant_id   uuid not null default app.current_tenant_id(),
  user_id     uuid not null default app.current_user_id(),
  kind        text not null,              -- accept | dismiss | open | run | action | ...
  object_key  text,
  record_id   uuid,
  action      text,                       -- free-form action name, e.g. 'run_report', 'export'
  sig         text,                       -- a stable key for a specific suggestion (for dismissals)
  context     jsonb,
  created_at  timestamptz not null default now()
);
create index assist_events_recent on assist_events (tenant_id, user_id, created_at desc);
create index assist_events_dismiss on assist_events (tenant_id, user_id, kind, sig) where sig is not null;

-- user_id = all-zero uuid means the whole workspace (everyone); otherwise a specific person.
create table assist_patterns (
  tenant_id   uuid not null default app.current_tenant_id(),
  user_id     uuid not null,
  kind        text not null check (kind in ('field', 'next')),
  object_key  text not null,
  context     text not null default '',   -- conditioning key (reserved for future use), '' = unconditional
  field       text not null default '',   -- for kind='field': the field name; '' for 'next'
  value       text not null default '',   -- for 'field': the chosen value; for 'next': the next object key
  weight      double precision not null default 0,  -- recency-decayed count
  hits        integer not null default 0,           -- raw count
  last_seen   timestamptz,
  updated_at  timestamptz not null default now(),
  primary key (tenant_id, user_id, kind, object_key, context, field, value)
);
create index assist_patterns_lookup on assist_patterns (tenant_id, kind, object_key, context, weight desc);

create table assist_sweep_state (
  tenant_id     uuid primary key default app.current_tenant_id(),
  last_audit_at timestamptz,
  last_run_at   timestamptz
);

create table assist_prefs (
  tenant_id  uuid not null default app.current_tenant_id(),
  user_id    uuid not null default app.current_user_id(),
  enabled    boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (tenant_id, user_id)
);

do $$
declare t text;
begin
  foreach t in array array['assist_events', 'assist_patterns', 'assist_sweep_state', 'assist_prefs'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I as permissive for all to public
      using (tenant_id = (select app.current_tenant_id()))
      with check (tenant_id = (select app.current_tenant_id()))$p$, t);
    execute format('grant select, insert, update, delete on %I to synapse_app', t);
  end loop;
end
$$;
