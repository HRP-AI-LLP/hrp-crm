/**
 * Cost centres — a posting dimension (department / branch / cost centre) alongside projects.
 * The dimension itself lives on journal_lines; this module is the master-data CRUD.
 */
import { badRequest, notFound } from '../../lib/errors';
import type { RecordCtx } from '../records';
import { assertBooksAdmin } from './ledger';

export interface CostCenterInput {
  code: string;
  name: string;
  parentId?: string | null;
  isActive?: boolean;
}

export async function listCostCenters(ctx: RecordCtx, opts: { activeOnly?: boolean } = {}) {
  return ctx.tx.query<{ id: string; code: string; name: string; parent_id: string | null; is_active: boolean; lines: number }>(
    `select c.id, c.code, c.name, c.parent_id, c.is_active,
            (select count(*)::int from journal_lines jl where jl.tenant_id = c.tenant_id and jl.cost_center_id = c.id) as lines
       from cost_centers c
      where c.tenant_id = $1 and ($2::boolean is not true or c.is_active)
      order by c.code`,
    [ctx.tenantId, opts.activeOnly ?? false],
  );
}

async function assertParent(ctx: RecordCtx, parentId: string | null | undefined, selfId?: string) {
  if (!parentId) return null;
  if (parentId === selfId) throw badRequest('A cost centre cannot be its own parent');
  const p = await ctx.tx.one<{ id: string }>(`select id from cost_centers where tenant_id = $1 and id = $2`, [ctx.tenantId, parentId]);
  if (!p) throw badRequest('The parent cost centre does not exist');
  return parentId;
}

export async function createCostCenter(ctx: RecordCtx, input: CostCenterInput) {
  await assertBooksAdmin(ctx);
  const code = input.code.trim();
  const name = input.name.trim();
  if (!code || !name) throw badRequest('A cost centre needs a code and a name');
  const parent = await assertParent(ctx, input.parentId);
  const dup = await ctx.tx.one(`select 1 from cost_centers where tenant_id = $1 and lower(code) = lower($2)`, [ctx.tenantId, code]);
  if (dup) throw badRequest(`A cost centre with code "${code}" already exists`);
  const r = await ctx.tx.one<{ id: string }>(
    `insert into cost_centers (tenant_id, code, name, parent_id, is_active) values ($1, $2, $3, $4, $5) returning id`,
    [ctx.tenantId, code, name, parent, input.isActive ?? true],
  );
  return { id: r!.id };
}

export async function updateCostCenter(ctx: RecordCtx, id: string, input: Partial<CostCenterInput>) {
  await assertBooksAdmin(ctx);
  const cur = await ctx.tx.one<{ id: string }>(`select id from cost_centers where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!cur) throw notFound('Cost centre not found');
  if (input.code !== undefined) {
    const code = input.code.trim();
    if (!code) throw badRequest('A cost centre needs a code');
    const dup = await ctx.tx.one(`select 1 from cost_centers where tenant_id = $1 and lower(code) = lower($2) and id <> $3`, [ctx.tenantId, code, id]);
    if (dup) throw badRequest(`A cost centre with code "${code}" already exists`);
  }
  const parent = input.parentId !== undefined ? await assertParent(ctx, input.parentId, id) : undefined;
  await ctx.tx.query(
    `update cost_centers set
       code = coalesce($3, code),
       name = coalesce($4, name),
       parent_id = case when $5 then $6 else parent_id end,
       is_active = coalesce($7, is_active)
     where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id, input.code?.trim() ?? null, input.name?.trim() ?? null, input.parentId !== undefined, parent ?? null, input.isActive ?? null],
  );
  return { id };
}

/** Cost centres are archived (is_active = false), never deleted, so historic postings keep their dimension. */
export async function archiveCostCenter(ctx: RecordCtx, id: string, isActive: boolean) {
  await assertBooksAdmin(ctx);
  const r = await ctx.tx.query(`update cost_centers set is_active = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, isActive]);
  if (!r.length && !(await ctx.tx.one(`select 1 from cost_centers where tenant_id = $1 and id = $2`, [ctx.tenantId, id]))) throw notFound('Cost centre not found');
  return { id, isActive };
}
