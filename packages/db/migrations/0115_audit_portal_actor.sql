-- Attribute activity-log entries to a customer-portal client (an external portal_user), so the admin
-- activity log shows what clients did, not just "System". actor_id stays null for client actions
-- (portal users are not rows in `users`); the client is named via portal_user_id instead.
alter table audit_logs add column portal_user_id uuid;
create index audit_logs_portal on audit_logs (tenant_id, portal_user_id, created_at desc) where portal_user_id is not null;
