-- 0113: "View as" (impersonation). An owner / user-admin can run the app as another user (internal)
-- or as a customer-portal client (external) to see exactly what they see — including their real data.
-- Anchored to the admin's SESSION FAMILY (survives token refresh, dies on sign-out), time-limited, and
-- recorded here so every view-as is auditable. Security gates (status, MFA) always apply to the admin.
create table if not exists impersonations (
  id                   uuid primary key default app.uuidv7(),
  tenant_id            uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  admin_user_id        uuid not null,
  admin_session_family uuid not null,
  target_kind          text not null default 'user' check (target_kind in ('user', 'portal')),
  target_user_id       uuid,
  target_portal_user_id uuid,
  reason               text,
  started_at           timestamptz not null default now(),
  expires_at           timestamptz not null,
  ended_at             timestamptz,
  created_at           timestamptz not null default now(),
  foreign key (tenant_id, admin_user_id) references users (tenant_id, id) on delete cascade,
  foreign key (tenant_id, target_user_id) references users (tenant_id, id) on delete cascade,
  foreign key (tenant_id, target_portal_user_id) references portal_users (tenant_id, id) on delete cascade
);
create index if not exists impersonations_active on impersonations (tenant_id, admin_session_family) where ended_at is null;
create index if not exists impersonations_audit on impersonations (tenant_id, admin_user_id, started_at desc);

alter table impersonations enable row level security;
alter table impersonations force row level security;
do $$ begin
  if not exists (select 1 from pg_policies where tablename = 'impersonations' and policyname = 'tenant_isolation') then
    create policy tenant_isolation on impersonations as permissive for all to public
      using (tenant_id = (select app.current_tenant_id())) with check (tenant_id = (select app.current_tenant_id()));
  end if;
end $$;
grant select, insert, update, delete on impersonations to synapse_app;
