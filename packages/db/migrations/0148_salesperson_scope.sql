-- Tighten the built-in Salesperson (sales_rep) role so a sales rep sees only their OWN records
-- (leads, accounts, contacts, deals, quotes) and a minimal set of areas (CRM, Calls, GeM bids) —
-- no Operations, Engage, Plan or Assist. Leads/deals/quotes were already own-scoped; the default
-- "*" rule was "read:all", which exposed every account and contact. This fixes existing workspaces;
-- the seed for new workspaces is updated separately.
update roles
   set permissions = jsonb_set(
         jsonb_set(
           permissions,
           '{objects,*}',
           '{"read":"own","create":true,"update":"own","delete":"none"}'::jsonb,
           true
         ),
         '{apps}',
         '["crm","calls","intake"]'::jsonb,
         true
       )
 where key = 'sales_rep'
   and is_system
   and permissions ? 'objects';
