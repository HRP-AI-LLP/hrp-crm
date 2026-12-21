-- Expenses follow object permissions. The sales roles carry a wildcard default, so without an explicit
-- pin they can read every expense in the workspace. Scope the 'expense' object to own for the sales
-- roles so a salesperson sees only the expenses they raised. Finance roles (accounts, accountant,
-- chartered_accountant) are untouched and keep full visibility — they do the books.
update roles
   set permissions = jsonb_set(permissions, '{objects,expense}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true)
 where key in ('sales_rep', 'sales_manager') and is_system and permissions ? 'objects';

-- New workspaces: pin it in the insert trigger alongside the other sales-role object pins.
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
    new.permissions := jsonb_set(new.permissions, '{objects,expense}',     '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true);
  end if;
  return new;
end
$$;
