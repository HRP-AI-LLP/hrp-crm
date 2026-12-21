-- Tighten the built-in Sales Manager (sales_manager) role to match the Salesperson: own-scope records
-- (leads, accounts, contacts, deals, quotes — own only), areas limited to CRM + Calls + GeM bids, and
-- no admin areas. Applies to existing workspaces.
update roles
   set permissions = jsonb_set(
         jsonb_set(
           jsonb_set(permissions, '{objects,*}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true),
           '{apps}', '["crm","calls","intake"]'::jsonb, true
         ),
         '{admin}', '[]'::jsonb, true
       )
 where key = 'sales_manager' and is_system and permissions ? 'objects';

-- New workspaces: areas for the Sales Manager, and own-scope its default object rule on insert.
create or replace function app.role_areas(p_key text) returns jsonb
language sql immutable as $$
  select case p_key
    when 'admin' then '["*"]'
    when 'read_only' then '["*"]'
    when 'sales_manager' then '["crm","calls","intake"]'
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
  -- Salesperson / Sales Manager default: own-scope records, not read-all
  if new.key in ('sales_rep', 'sales_manager') and new.is_system and new.permissions ? 'objects'
     and (new.permissions #>> '{objects,*,read}') = 'all' then
    new.permissions := jsonb_set(new.permissions, '{objects,*}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true);
  end if;
  return new;
end
$$;
