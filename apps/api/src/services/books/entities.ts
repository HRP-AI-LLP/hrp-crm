/**
 * Legal entities within a workspace (multi-entity accounting).
 * The dimension lives on journal_lines.entity_id (null = the primary entity). Consolidated reporting
 * reads across entities; inter-company eliminations use the party links (which customer/vendor is a
 * sibling entity).
 */
import { badRequest, notFound } from '../../lib/errors';
import type { RecordCtx } from '../records';
import { assertBooksAdmin, ensureBooks } from './ledger';

export interface EntityInput {
  name: string;
  legalName?: string | null;
  gstin?: string | null;
  pan?: string | null;
  invoicePrefix?: string | null;
  partyAccountId?: string | null;
  partyVendorId?: string | null;
  isActive?: boolean;
}

/** The workspace's primary entity id (lines with a null entity belong to it). */
export async function primaryEntityId(ctx: RecordCtx): Promise<string> {
  const r = await ctx.tx.one<{ id: string }>(`select id from entities where tenant_id = $1 and is_primary`, [ctx.tenantId]);
  if (r) return r.id;
  await ensureBooks(ctx.tx, ctx.tenantId);
  const again = await ctx.tx.one<{ id: string }>(`select id from entities where tenant_id = $1 and is_primary`, [ctx.tenantId]);
  if (!again) throw badRequest('The workspace has no primary entity');
  return again.id;
}

export async function listEntities(ctx: RecordCtx, opts: { activeOnly?: boolean } = {}) {
  await ensureBooks(ctx.tx, ctx.tenantId);
  return ctx.tx.query<{ id: string; name: string; legal_name: string | null; gstin: string | null; pan: string | null; invoice_prefix: string | null; party_account_id: string | null; party_vendor_id: string | null; is_primary: boolean; is_active: boolean; lines: number }>(
    `select e.id, e.name, e.legal_name, e.gstin, e.pan, e.invoice_prefix, e.party_account_id, e.party_vendor_id, e.is_primary, e.is_active,
            (select count(*)::int from journal_lines jl where jl.tenant_id = e.tenant_id and (jl.entity_id = e.id or (jl.entity_id is null and e.is_primary))) as lines
       from entities e
      where e.tenant_id = $1 and ($2::boolean is not true or e.is_active)
      order by e.is_primary desc, e.name`,
    [ctx.tenantId, opts.activeOnly ?? false],
  );
}

const norm = (v: string | null | undefined) => (v && v.trim() ? v.trim().toUpperCase() : null);

export async function createEntity(ctx: RecordCtx, input: EntityInput) {
  await assertBooksAdmin(ctx);
  await ensureBooks(ctx.tx, ctx.tenantId);
  const name = input.name.trim();
  if (!name) throw badRequest('An entity needs a name');
  const r = await ctx.tx.one<{ id: string }>(
    `insert into entities (tenant_id, name, legal_name, gstin, pan, invoice_prefix, party_account_id, party_vendor_id, is_primary, is_active)
     values ($1, $2, $3, $4, $5, $6, $7, $8, false, $9) returning id`,
    [ctx.tenantId, name, input.legalName?.trim() || null, norm(input.gstin), norm(input.pan), norm(input.invoicePrefix), input.partyAccountId ?? null, input.partyVendorId ?? null, input.isActive ?? true],
  );
  return { id: r!.id };
}

export async function updateEntity(ctx: RecordCtx, id: string, input: Partial<EntityInput>) {
  await assertBooksAdmin(ctx);
  const cur = await ctx.tx.one<{ id: string }>(`select id from entities where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!cur) throw notFound('Entity not found');
  await ctx.tx.query(
    `update entities set
       name = coalesce($3, name),
       legal_name = case when $4 then $5 else legal_name end,
       gstin = case when $6 then $7 else gstin end,
       pan = case when $8 then $9 else pan end,
       party_account_id = case when $10 then $11 else party_account_id end,
       party_vendor_id = case when $12 then $13 else party_vendor_id end,
       is_active = coalesce($14, is_active),
       invoice_prefix = case when $15 then $16 else invoice_prefix end
     where tenant_id = $1 and id = $2`,
    [
      ctx.tenantId, id,
      input.name?.trim() ?? null,
      input.legalName !== undefined, input.legalName?.trim() || null,
      input.gstin !== undefined, norm(input.gstin),
      input.pan !== undefined, norm(input.pan),
      input.partyAccountId !== undefined, input.partyAccountId ?? null,
      input.partyVendorId !== undefined, input.partyVendorId ?? null,
      input.isActive ?? null,
      input.invoicePrefix !== undefined, norm(input.invoicePrefix),
    ],
  );
  return { id };
}

/** The primary entity cannot be archived (every workspace keeps one). */
export async function archiveEntity(ctx: RecordCtx, id: string, isActive: boolean) {
  await assertBooksAdmin(ctx);
  const e = await ctx.tx.one<{ is_primary: boolean }>(`select is_primary from entities where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!e) throw notFound('Entity not found');
  if (e.is_primary && !isActive) throw badRequest('The primary entity cannot be archived');
  await ctx.tx.query(`update entities set is_active = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, isActive]);
  return { id, isActive };
}
