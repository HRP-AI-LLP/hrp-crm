-- Two-factor convenience: remember a device for 12h after a successful second factor, and add
-- email OTP as an alternative second factor (for people without their phone).

-- 1) email OTP codes live in user_tokens as a new kind
alter table user_tokens drop constraint if exists user_tokens_kind_check;
alter table user_tokens add constraint user_tokens_kind_check
  check (kind in ('invite', 'reset', 'mfa', 'mfa_email'));

-- 2) trusted devices: a 12h token (hashed) per device that skips the second factor at sign-in
create table mfa_trusted_devices (
  id           uuid primary key default app.uuidv7(),
  tenant_id    uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  user_id      uuid not null,
  token_hash   text not null unique,
  expires_at   timestamptz not null,                       -- set to the moment the code was entered + 12h
  user_agent   text,
  ip           text,
  created_at   timestamptz not null default now(),
  last_used_at timestamptz,
  foreign key (tenant_id, user_id) references users (tenant_id, id) on delete cascade
);
create index mfa_trusted_devices_user on mfa_trusted_devices (tenant_id, user_id);
create index mfa_trusted_devices_expiry on mfa_trusted_devices (expires_at);

do $$
begin
  execute 'alter table mfa_trusted_devices enable row level security';
  execute 'alter table mfa_trusted_devices force row level security';
  execute $p$create policy tenant_isolation on mfa_trusted_devices as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on mfa_trusted_devices to synapse_app';
end
$$;
