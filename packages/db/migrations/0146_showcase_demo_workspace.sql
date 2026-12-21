-- Many SaaS products need a workspace/organisation/tenant id at login in addition to email+password.
alter table showcase_items add column if not exists demo_workspace text;
