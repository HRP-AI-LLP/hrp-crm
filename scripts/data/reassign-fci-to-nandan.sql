-- ─────────────────────────────────────────────────────────────────────────────
-- Reassign all Food Corporation of India (FCI) records to Nandan as the owner.
-- Nandan brought the FCI contract, so he should own its account, contacts, leads,
-- deals and quotes (so that with own-scope visibility he actually sees them).
--
-- HOW TO RUN (owner connection):
--   1) Load your env:  (PowerShell) the DATABASE_URL_OWNER from .env
--   2) psql "$DATABASE_URL_OWNER" -f scripts/data/reassign-fci-to-nandan.sql
--
-- It is SELECT-first: it prints what it WOULD change, then (only if you uncomment
-- the final COMMIT) applies it. Review the NOTICE counts before committing.
-- Scoped to your tenant only; adjust the three lookups if the names differ.
-- ─────────────────────────────────────────────────────────────────────────────
\set ON_ERROR_STOP on
begin;
do $$
declare
  v_tenant uuid;
  v_nandan uuid;
  v_acct   uuid;
  n_acct int; n_con int; n_deal int; n_quote int; n_lead int;
begin
  select id into v_tenant from tenants where lower(name) like '%hrp ai%' order by created_at limit 1;
  if v_tenant is null then raise exception 'Tenant (HRP AI) not found — set v_tenant lookup'; end if;
  perform set_config('app.tenant_id', v_tenant::text, true);

  select id into v_nandan from users
   where tenant_id = v_tenant and (lower(full_name) like 'nandan%' or lower(email) like 'nandan%') limit 1;
  select id into v_acct from accounts
   where tenant_id = v_tenant and lower(name) like '%food corporation of india%' and deleted_at is null limit 1;
  if v_nandan is null then raise exception 'Nandan user not found — check the name/email lookup'; end if;
  if v_acct   is null then raise exception 'FCI account not found — check the account name lookup'; end if;

  update accounts set owner_id = v_nandan where tenant_id = v_tenant and id = v_acct;                                   get diagnostics n_acct  = row_count;
  update contacts set owner_id = v_nandan where tenant_id = v_tenant and account_id = v_acct and deleted_at is null;    get diagnostics n_con   = row_count;
  update deals    set owner_id = v_nandan where tenant_id = v_tenant and account_id = v_acct and deleted_at is null;    get diagnostics n_deal  = row_count;
  update quotes   set owner_id = v_nandan where tenant_id = v_tenant and account_id = v_acct and deleted_at is null;    get diagnostics n_quote = row_count;
  update leads    set owner_id = v_nandan where tenant_id = v_tenant
        and (converted_account_id = v_acct or lower(company) like '%food corporation of india%') and deleted_at is null; get diagnostics n_lead = row_count;

  raise notice 'Nandan=% FCI account=%', v_nandan, v_acct;
  raise notice 'Reassigned -> account:% contacts:% deals:% quotes:% leads:%', n_acct, n_con, n_deal, n_quote, n_lead;
end $$;
-- Review the NOTICE counts above. If correct, change the next line to COMMIT; otherwise it rolls back.
ROLLBACK;
-- COMMIT;
