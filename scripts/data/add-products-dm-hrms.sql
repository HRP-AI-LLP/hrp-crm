-- One-off: add HRP AI's two products to the sales Products catalog (so they can go on quotes/invoices).
-- Idempotent (skips if a product of the same name already exists). Price, HSN/SAC and tax are left at
-- defaults for you to set in Products afterwards. Not a migration.
do $$
declare v_tenant uuid; n int := 0;
begin
  select id into v_tenant from tenants where lower(name) like '%hrp ai%' order by created_at limit 1;
  if v_tenant is null then raise exception 'HRP AI tenant not found'; end if;

  insert into products (tenant_id, name, family, description, is_active)
  select v_tenant, 'Digital Marketing Studio', 'Software',
         'AI-powered digital marketing studio — plan, create, schedule, publish and analyse social and marketing content across channels (dm.hrpai.in).', true
   where not exists (select 1 from products where tenant_id = v_tenant and lower(name) = lower('Digital Marketing Studio') and deleted_at is null);
  get diagnostics n = row_count; raise notice 'Digital Marketing Studio: % added', n;

  insert into products (tenant_id, name, family, description, is_active)
  select v_tenant, 'HRP HRMS', 'Software',
         'Cloud HRMS for the employee lifecycle — onboarding, attendance, leave, payroll and compliance (hrms.hrpai.in).', true
   where not exists (select 1 from products where tenant_id = v_tenant and lower(name) = lower('HRP HRMS') and deleted_at is null);
  get diagnostics n = row_count; raise notice 'HRP HRMS: % added', n;
end $$;
COMMIT;
