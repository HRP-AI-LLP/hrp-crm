-- Showcase: a production-grade catalogue of in-house PRODUCTS and a portfolio of CLIENT PROJECTS.
-- Each item carries marketing detail, demo/production URLs, documents (uploaded files and/or links)
-- and screenshots. Items can be published internally and optionally made public via a shareable slug.
-- A client-project item may link an existing project, or be a standalone hand-made entry.
create table showcase_items (
  id           uuid primary key default app.uuidv7(),
  tenant_id    uuid not null default app.current_tenant_id() references tenants (id) on delete cascade,
  kind         text not null check (kind in ('product', 'client_project')),
  name         text not null check (length(name) between 1 and 200),
  tagline      text check (length(tagline) <= 300),
  summary      text,                                       -- long description (markdown)
  category     text,
  industry     text,
  client_name  text,                                       -- for client projects
  outcome      text,                                       -- results / impact (client projects)
  status       text not null default 'draft' check (status in ('draft', 'published')),
  featured     boolean not null default false,
  demo_url     text,
  prod_url     text,
  repo_url     text,
  tech_stack   jsonb not null default '[]'::jsonb,         -- ["Flutter","AWS",…]
  docs         jsonb not null default '[]'::jsonb,         -- [{label,kind,url?,fileId?}]
  screenshots  jsonb not null default '[]'::jsonb,         -- [{fileId?|url?,caption?}]
  hero_file_id uuid,
  hero_url     text,
  project_id   uuid,                                       -- optional link to a real project
  is_public    boolean not null default false,
  public_slug  text,
  position     integer not null default 100,
  created_by   uuid default app.current_user_id(),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, public_slug),
  foreign key (tenant_id, project_id) references projects (tenant_id, id) on delete set null
);
create index showcase_items_scope on showcase_items (tenant_id, kind, status, position);
create index showcase_items_public on showcase_items (tenant_id, public_slug) where is_public;
do $$
begin
  execute 'alter table showcase_items enable row level security';
  execute 'alter table showcase_items force row level security';
  execute $p$create policy tenant_isolation on showcase_items as permissive for all to public
    using (tenant_id = (select app.current_tenant_id()))
    with check (tenant_id = (select app.current_tenant_id()))$p$;
  execute 'grant select, insert, update, delete on showcase_items to synapse_app';
end
$$;
