-- A salesperson needs to raise quotations for their own deals, but not sales orders or price lists.
-- Give the sales roles the Sales area with own quotes + product read, and pin sales_order / price_book
-- to no access so those nav items and records stay hidden.
update roles
   set permissions = jsonb_set(
         jsonb_set(
           jsonb_set(permissions, '{objects,quote}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true),
           '{objects,product}', '{"read":"all","create":false,"update":"none","delete":"none"}'::jsonb, true
         ) || jsonb_build_object('apps', (permissions->'apps') || '["sales"]'::jsonb),
         '{objects,sales_order}', '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true)
 where key in ('sales_rep', 'sales_manager') and is_system and permissions ? 'objects';

update roles
   set permissions = jsonb_set(permissions, '{objects,price_book}', '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true)
 where key in ('sales_rep', 'sales_manager') and is_system and permissions ? 'objects';

-- New workspaces: areas include 'sales'; keep the object pins in the insert trigger.
create or replace function app.role_areas(p_key text) returns jsonb
language sql immutable as $$
  select case p_key
    when 'admin' then '["*"]'
    when 'read_only' then '["*"]'
    when 'sales_manager' then '["crm","sales","calls","intake"]'
    when 'sales_rep' then '["crm","sales","calls","intake"]'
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
  if new.key in ('sales_rep', 'sales_manager') and new.is_system and new.permissions ? 'objects'
     and (new.permissions #>> '{objects,*,read}') = 'all' then
    new.permissions := jsonb_set(new.permissions, '{objects,*}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true);
  end if;
  if new.key in ('sales_rep', 'sales_manager') and new.is_system and new.permissions ? 'objects' then
    new.permissions := jsonb_set(new.permissions, '{objects,project}',     '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true);
    new.permissions := jsonb_set(new.permissions, '{objects,sales_order}', '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true);
    new.permissions := jsonb_set(new.permissions, '{objects,price_book}',  '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true);
    new.permissions := jsonb_set(new.permissions, '{objects,product}',     '{"read":"all","create":false,"update":"none","delete":"none"}'::jsonb, true);
  end if;
  return new;
end
$$;
