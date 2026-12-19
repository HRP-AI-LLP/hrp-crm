-- Fine-grained project role capabilities. Each catalogue role can carry an explicit cap list;
-- when null, the app falls back to the built-in default for that role (see @synapse/shared project-caps).
alter table project_role_catalog add column if not exists caps jsonb;
