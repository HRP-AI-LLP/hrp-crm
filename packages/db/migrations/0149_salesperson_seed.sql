-- New workspaces: ship the Salesperson (sales_rep) role already tightened.
-- app.role_areas() supplies a role's areas on insert (via the roles_with_areas trigger); give the
-- Salesperson CRM + Calls + GeM bids only. The trigger also now own-scopes the Salesperson's default
-- object rule, so a sales rep sees only their own records from the moment the workspace is created.

create or replace function app.role_areas(p_key text) returns jsonb
language sql immutable as $$
  select case p_key
    when 'admin' then '["*"]'
    when 'read_only' then '["*"]'
    when 'sales_manager' then '["crm","sales","marketing","inbox","calls","service","operations","insights","knowledge"]'
    when 'sales_rep' then '["crm","calls","intake"]'
    when 'project_manager' then '["projects","it","calls","insights","knowledge"]'
    when 'project_member' then '["projects","calls","knowledge"]'
    when 'inventory_manager' then '["operations","sales","knowledge"]'
    when 'operations' then '["operations","sales","knowledge"]'
    when 'technician' then '["operations","service","knowledge"]'
    when 'service_agent' then '["service","inbox","crm","knowledge"]'
    when 'accounts' then '["billing","books","gst","intake","sales","crm","insights","knowledge"]'
    when 'accountant' then '["billing","books","gst","intake","insights","knowledge"]'
    when 'chartered_accountant' then '["books","gst","billing"]'
    when 'production_manager' then '["manufacturing","operations","knowledge"]'
    when 'shop_floor' then '["manufacturing"]'
    else '["*"]'
  end::jsonb
$$;

create or replace function app.roles_with_areas() returns trigger
language plpgsql as $$
begin
  if not (new.permissions ? 'apps') then
    new.permissions := new.permissions || jsonb_build_object('apps', app.role_areas(new.key));
  end if;
  -- Salesperson default: own-scope records (leads/accounts/contacts/deals/quotes), not read-all
  if new.key = 'sales_rep' and new.is_system and new.permissions ? 'objects'
     and (new.permissions #>> '{objects,*,read}') = 'all' then
    new.permissions := jsonb_set(new.permissions, '{objects,*}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true);
  end if;
  return new;
end
$$;
