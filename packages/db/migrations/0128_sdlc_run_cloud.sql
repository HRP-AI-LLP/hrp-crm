-- Which cloud connection an AI delivery run deploys to. The IaC document and the code step read it
-- so the coding agent provisions and deploys to that cloud (behind the approval gate).
alter table sdlc_runs
  add column cloud_connection_id uuid,
  add constraint sdlc_runs_cloud_fk foreign key (tenant_id, cloud_connection_id)
    references cloud_connections (tenant_id, id) on delete set null;
