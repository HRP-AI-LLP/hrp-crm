-- Classify projects: a fixed delivery type and a free-text business domain (industry/area).
-- project_code already exists (0030); it is now auto-generated and required at the app layer.
alter table projects add column project_type text check (project_type in ('development', 'implementation', 'support_amc', 'consulting', 'other'));
alter table projects add column domain text check (length(domain) <= 80);
