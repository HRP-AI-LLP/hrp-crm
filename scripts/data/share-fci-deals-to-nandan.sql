-- ─────────────────────────────────────────────────────────────────────────────
-- Share all Food Corporation of India (FCI) records (account, contacts, leads, deals, quotes)
-- with Nandan, keeping Prashant as
-- the owner. Nandan then sees (and can edit) the FCI deals under own-scope, because
-- record-level visibility includes record_shares. No ownership changes.
--
-- RUN (owner connection):  psql "$DATABASE_URL_OWNER" -f scripts/data/share-fci-deals-to-nandan.sql
-- Review-first: prints how many shares it will add, then ROLLBACKs. Flip to COMMIT to apply.
-- Change access 'edit' -> 'read' below if he should only view, not edit.
-- ─────────────────────────────────────────────────────────────────────────────
\set ON_ERROR_STOP on
begin;
do $$
declare
  v_tenant uuid; v_nandan uuid; v_acct uuid; n_deal int; n_quote int; n_acct int; n_con int; n_lead int;
begin
  select id into v_tenant from tenants where lower(name) like '%hrp ai%' order by created_at limit 1;
  if v_tenant is null then raise exception 'Tenant (HRP AI) not found'; end if;
  perform set_config('app.tenant_id', v_tenant::text, true);
  select id into v_nandan from users where tenant_id = v_tenant and (lower(full_name) like 'nandan%' or lower(email) like 'nandan%') limit 1;
  select id into v_acct   from accounts where tenant_id = v_tenant and lower(name) like '%food corporation of india%' and deleted_at is null limit 1;
  if v_nandan is null then raise exception 'Nandan user not found'; end if;
  if v_acct   is null then raise exception 'FCI account not found'; end if;

  insert into record_shares (tenant_id, object_key, record_id, user_id, access)
  select d.tenant_id, 'deal', d.id, v_nandan, 'edit'
    from deals d
   where d.tenant_id = v_tenant and d.account_id = v_acct and d.deleted_at is null
     and not exists (select 1 from record_shares rs where rs.tenant_id = d.tenant_id and rs.object_key = 'deal' and rs.record_id = d.id and rs.user_id = v_nandan);
  get diagnostics n_deal = row_count;

  -- also share the FCI quotes (comment out if not wanted)
  insert into record_shares (tenant_id, object_key, record_id, user_id, access)
  select q.tenant_id, 'quote', q.id, v_nandan, 'edit'
    from quotes q
   where q.tenant_id = v_tenant and q.account_id = v_acct and q.deleted_at is null
     and not exists (select 1 from record_shares rs where rs.tenant_id = q.tenant_id and rs.object_key = 'quote' and rs.record_id = q.id and rs.user_id = v_nandan);
  get diagnostics n_quote = row_count;

  -- the FCI account itself
  insert into record_shares (tenant_id, object_key, record_id, user_id, access)
  select v_tenant, 'account', v_acct, v_nandan, 'edit'
   where not exists (select 1 from record_shares rs where rs.tenant_id = v_tenant and rs.object_key = 'account' and rs.record_id = v_acct and rs.user_id = v_nandan);
  get diagnostics n_acct = row_count;

  -- FCI contacts
  insert into record_shares (tenant_id, object_key, record_id, user_id, access)
  select c.tenant_id, 'contact', c.id, v_nandan, 'edit'
    from contacts c
   where c.tenant_id = v_tenant and c.account_id = v_acct and c.deleted_at is null
     and not exists (select 1 from record_shares rs where rs.tenant_id = c.tenant_id and rs.object_key = 'contact' and rs.record_id = c.id and rs.user_id = v_nandan);
  get diagnostics n_con = row_count;

  -- FCI leads (converted to the account, or whose company names FCI)
  insert into record_shares (tenant_id, object_key, record_id, user_id, access)
  select l.tenant_id, 'lead', l.id, v_nandan, 'edit'
    from leads l
   where l.tenant_id = v_tenant and l.deleted_at is null
     and (l.converted_account_id = v_acct or lower(l.company) like '%food corporation of india%')
     and not exists (select 1 from record_shares rs where rs.tenant_id = l.tenant_id and rs.object_key = 'lead' and rs.record_id = l.id and rs.user_id = v_nandan);
  get diagnostics n_lead = row_count;

  raise notice 'Shared with Nandan(%) — account:% contacts:% leads:% deals:% quotes:% (owner unchanged)', v_nandan, n_acct, n_con, n_lead, n_deal, n_quote;
end $$;
-- Review the counts above. Change ROLLBACK -> COMMIT to apply.
ROLLBACK;
-- COMMIT;
