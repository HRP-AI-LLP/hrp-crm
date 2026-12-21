-- Least privilege for the sales roles: their wildcard default was read:all, so every object not
-- explicitly pinned (expenses, bills, journals, bank transactions, …) was company-wide visible. Pin
-- the wildcard to own so a salesperson sees only their own records plus anything shared with them
-- (record_shares honour 'own'). The broad reads they legitimately need stay pinned explicitly:
-- product = all; their leads/deals/quotes/accounts/contacts = own (+shares); project/sales_order/
-- price_book = none. admin keeps "*": all; read_only is intentionally view-everything and is left as
-- is (change it only if you want a restricted viewer instead).
update roles
   set permissions = jsonb_set(permissions, '{objects,*}', '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb, true)
 where key in ('sales_rep', 'sales_manager') and is_system
   and permissions ? 'objects'
   and (permissions #>> '{objects,*,read}') = 'all';

-- keep product readable to the whole workspace for quoting (the wildcard update above would have
-- lowered it), and keep the hidden-object pins intact.
update roles
   set permissions = jsonb_set(permissions, '{objects,product}', '{"read":"all","create":false,"update":"none","delete":"none"}'::jsonb, true)
 where key in ('sales_rep', 'sales_manager') and is_system and permissions ? 'objects';

-- Fresh-install seeds (seed_tenant_defaults) already start sales_manager/sales_rep with a wildcard,
-- but app.roles_with_areas() rewrites it to own on insert, so new workspaces are unaffected.
