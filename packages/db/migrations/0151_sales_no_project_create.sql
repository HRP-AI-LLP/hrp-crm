-- The tightened sales roles get the "*" object rule read:own/create:true, which also let a salesperson
-- CREATE projects and see the Projects nav's advanced items. A salesperson should not create projects;
-- they reach a project only by being added to its team. Pin the project object to no direct access.
update roles
   set permissions = jsonb_set(permissions, '{objects,project}', '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true)
 where key in ('sales_rep', 'sales_manager') and is_system and permissions ? 'objects';

-- New workspaces: same pin on insert for the sales roles.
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
    new.permissions := jsonb_set(new.permissions, '{objects,project}', '{"read":"none","create":false,"update":"none","delete":"none"}'::jsonb, true);
  end if;
  return new;
end
$$;
