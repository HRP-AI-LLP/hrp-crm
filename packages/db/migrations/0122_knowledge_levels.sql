-- Hierarchical chunking (RAPTOR-style): knowledge chunks carry an abstraction level, so the index
-- holds both the fine-grained leaf passages (level 0) and higher-level summaries — a per-source
-- overview (level 1) and a project-wide rollup (level 2). Retrieval then surfaces the right altitude:
-- a broad question matches an overview, a specific one matches a passage.
alter table project_knowledge_chunks add column level smallint not null default 0;
create index project_knowledge_chunks_level on project_knowledge_chunks (tenant_id, project_id, level);

-- allow a synthetic 'overview' source for the project-wide rollup node
alter table project_knowledge drop constraint project_knowledge_kind_check;
alter table project_knowledge add constraint project_knowledge_kind_check check (kind in ('call', 'document', 'artifact', 'overview'));
