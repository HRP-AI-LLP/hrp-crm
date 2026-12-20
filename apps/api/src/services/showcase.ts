/**
 * Showcase: in-house PRODUCT catalogue and CLIENT-PROJECT portfolio. Items carry marketing detail,
 * demo/production URLs, documents (uploaded files and/or links) and screenshots. Managers create and
 * publish them; any signed-in user can browse published items; an item can be made public via a
 * shareable slug (served, with its assets, by the public routes without a login).
 */
import { z } from 'zod';
import { hasAdmin } from '@synapse/shared';
import type { Env } from '../env';
import type { Tx } from '../lib/db';
import { ApiError, forbidden, notFound } from '../lib/errors';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { saveFile } from './files';
import type { RecordCtx } from './records';

const docSchema = z.object({ label: z.string().trim().max(120), kind: z.string().trim().max(40).optional(), url: z.string().trim().max(2000).optional(), fileId: z.string().uuid().optional() });
const shotSchema = z.object({ url: z.string().trim().max(2000).optional(), fileId: z.string().uuid().optional(), caption: z.string().trim().max(200).optional() });

export const createSchema = z.object({
  kind: z.enum(['product', 'client_project']),
  name: z.string().trim().min(1).max(200),
  tagline: z.string().trim().max(300).nullish(),
  summary: z.string().max(20000).nullish(),
  category: z.string().trim().max(80).nullish(),
  industry: z.string().trim().max(80).nullish(),
  clientName: z.string().trim().max(160).nullish(),
  outcome: z.string().max(4000).nullish(),
  demoUrl: z.string().trim().max(2000).nullish(),
  prodUrl: z.string().trim().max(2000).nullish(),
  repoUrl: z.string().trim().max(2000).nullish(),
  techStack: z.array(z.string().trim().max(60)).max(40).optional(),
  projectId: z.string().uuid().nullish(),
});
export const updateSchema = createSchema.partial().extend({
  status: z.enum(['draft', 'published']).optional(),
  featured: z.boolean().optional(),
  heroFileId: z.string().uuid().nullish(),
  heroUrl: z.string().trim().max(2000).nullish(),
  docs: z.array(docSchema).max(50).optional(),
  screenshots: z.array(shotSchema).max(50).optional(),
  position: z.number().int().optional(),
});

const canManage = (ctx: RecordCtx) =>
  ctx.principal.user.isOwner || ['crm', 'projects', 'insights', 'marketing'].some((a) => hasAdmin(ctx.principal.permissions, a));
const requireManage = (ctx: RecordCtx) => { if (!canManage(ctx)) throw forbidden('Only a manager can edit the showcase.'); };

const COLS = `id, kind, name, tagline, summary, category, industry, client_name, outcome, status, featured, demo_url, prod_url, repo_url, tech_stack, docs, screenshots, hero_file_id, hero_url, project_id, is_public, public_slug, position, created_at, updated_at, demo_username, demo_login_url, (demo_password_enc is not null) as has_demo_credentials`;

export async function list(ctx: RecordCtx, kind?: string) {
  const manager = canManage(ctx);
  const rows = await ctx.tx.query<Record<string, unknown>>(
    `select ${COLS} from showcase_items where tenant_id = $1 ${kind ? 'and kind = $2' : ''} ${manager ? '' : "and status = 'published'"} order by featured desc, position, updated_at desc`,
    kind ? [ctx.tenantId, kind] : [ctx.tenantId],
  );
  return { items: rows, canManage: manager };
}

export async function getOne(ctx: RecordCtx, id: string) {
  const row = await ctx.tx.one<Record<string, unknown>>(`select ${COLS} from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!row) throw notFound('Showcase item not found');
  if (row.status !== 'published' && !canManage(ctx)) throw notFound('Showcase item not found');
  return row;
}

export async function create(ctx: RecordCtx, input: z.infer<typeof createSchema>) {
  requireManage(ctx);
  const row = await ctx.tx.one<{ id: string }>(
    `insert into showcase_items (tenant_id, kind, name, tagline, summary, category, industry, client_name, outcome, demo_url, prod_url, repo_url, tech_stack, project_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [ctx.tenantId, input.kind, input.name, input.tagline ?? null, input.summary ?? null, input.category ?? null, input.industry ?? null, input.clientName ?? null, input.outcome ?? null,
     input.demoUrl ?? null, input.prodUrl ?? null, input.repoUrl ?? null, JSON.stringify(input.techStack ?? []), input.projectId ?? null],
  );
  return getOne(ctx, row!.id);
}

export async function update(ctx: RecordCtx, id: string, p: z.infer<typeof updateSchema>) {
  requireManage(ctx);
  const sets: string[] = [];
  const vals: unknown[] = [ctx.tenantId, id];
  const add = (col: string, v: unknown) => { sets.push(`${col} = $${vals.length + 1}`); vals.push(v); };
  const map: [string, string][] = [['name', 'name'], ['tagline', 'tagline'], ['summary', 'summary'], ['category', 'category'], ['industry', 'industry'], ['clientName', 'client_name'], ['outcome', 'outcome'], ['demoUrl', 'demo_url'], ['prodUrl', 'prod_url'], ['repoUrl', 'repo_url'], ['heroFileId', 'hero_file_id'], ['heroUrl', 'hero_url'], ['status', 'status'], ['projectId', 'project_id']];
  for (const [k, col] of map) if ((p as Record<string, unknown>)[k] !== undefined) add(col, (p as Record<string, unknown>)[k]);
  if (p.featured !== undefined) add('featured', p.featured);
  if (p.position !== undefined) add('position', p.position);
  if (p.techStack !== undefined) add('tech_stack', JSON.stringify(p.techStack));
  if (p.docs !== undefined) add('docs', JSON.stringify(p.docs));
  if (p.screenshots !== undefined) add('screenshots', JSON.stringify(p.screenshots));
  if (!sets.length) return getOne(ctx, id);
  sets.push('updated_at = now()');
  const r = await ctx.tx.query(`update showcase_items set ${sets.join(', ')} where tenant_id = $1 and id = $2 returning id`, vals);
  if (!r.length) throw notFound('Showcase item not found');
  return getOne(ctx, id);
}

export async function remove(ctx: RecordCtx, id: string) {
  requireManage(ctx);
  const r = await ctx.tx.query(`delete from showcase_items where tenant_id = $1 and id = $2 returning id`, [ctx.tenantId, id]);
  if (!r.length) throw notFound('Showcase item not found');
  return { ok: true };
}

const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';

export async function setPublic(ctx: RecordCtx, id: string, on: boolean) {
  requireManage(ctx);
  const cur = await ctx.tx.one<{ name: string; public_slug: string | null; status: string }>(`select name, public_slug, status from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!cur) throw notFound('Showcase item not found');
  let slug = cur.public_slug;
  if (on && !slug) {
    const base = slugify(cur.name);
    slug = base;
    for (let n = 0; n < 50; n++) {
      const taken = await ctx.tx.one(`select 1 from showcase_items where tenant_id = $1 and public_slug = $2 and id <> $3`, [ctx.tenantId, slug, id]);
      if (!taken) break;
      slug = `${base}-${Math.random().toString(36).slice(2, 6)}`;
    }
  }
  // making an item public also publishes it, so a shared link always resolves
  await ctx.tx.query(`update showcase_items set is_public = $3, public_slug = $4, status = case when $3 then 'published' else status end, updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, id, on, slug]);
  return getOne(ctx, id);
}

/** Upload an asset (hero image, screenshot or document) attached to a showcase item. Returns the file id. */
export async function uploadAsset(ctx: RecordCtx, env: Env, id: string, name: string, bytes: Uint8Array) {
  requireManage(ctx);
  const item = await ctx.tx.one<{ id: string }>(`select id from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!item) throw notFound('Showcase item not found');
  const saved = await saveFile(ctx, env, { objectKey: 'showcase', recordId: id, name, bytes }, { system: true });
  return { fileId: saved.id, name: saved.name };
}

/* ───────────── demo credentials (admin-managed; login for any showcase user) ───────────── */

export const demoSchema = z.object({
  username: z.string().trim().max(200).nullish(),
  password: z.string().max(400).optional(), // undefined = keep existing, '' / null = clear, else set
  loginUrl: z.string().trim().max(2000).nullish(),
});

/** Set/clear a showcase item's demo login (admin only). Password is encrypted at rest. */
export async function setDemo(ctx: RecordCtx, env: Env, id: string, input: z.infer<typeof demoSchema>) {
  requireManage(ctx);
  const item = await ctx.tx.one<{ id: string }>(`select id from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!item) throw notFound('Showcase item not found');
  const sets: string[] = ['demo_username = $3', 'demo_login_url = $4'];
  const vals: unknown[] = [ctx.tenantId, id, input.username ?? null, input.loginUrl ?? null];
  if (input.password !== undefined) {
    if (!input.password) {
      sets.push('demo_password_enc = null');
    } else {
      if (!env.DATA_ENCRYPTION_KEY) throw new ApiError(500, 'not_configured', 'Demo passwords cannot be stored: DATA_ENCRYPTION_KEY is not configured on this deployment.');
      const encd = await encryptSecret(env.DATA_ENCRYPTION_KEY, input.password, ctx.tenantId);
      sets.push(`demo_password_enc = $${vals.length + 1}`);
      vals.push(encd);
    }
  }
  sets.push('updated_at = now()');
  await ctx.tx.query(`update showcase_items set ${sets.join(', ')} where tenant_id = $1 and id = $2`, vals);
  return getOne(ctx, id);
}

/** Return the demo login for a published item (any signed-in showcase user), decrypting the password. */
export async function demoLogin(ctx: RecordCtx, env: Env, id: string) {
  const row = await ctx.tx.one<{ status: string; demo_username: string | null; demo_password_enc: string | null; demo_login_url: string | null; demo_url: string | null }>(
    `select status, demo_username, demo_password_enc, demo_login_url, demo_url from showcase_items where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id],
  );
  if (!row) throw notFound('Showcase item not found');
  if (row.status !== 'published' && !canManage(ctx)) throw notFound('Showcase item not found');
  if (!row.demo_username && !row.demo_password_enc) throw notFound('No demo login is set for this item');
  let password: string | null = null;
  if (row.demo_password_enc && env.DATA_ENCRYPTION_KEY) {
    try {
      password = await decryptSecret(env.DATA_ENCRYPTION_KEY, row.demo_password_enc, ctx.tenantId);
    } catch {
      password = null;
    }
  }
  return { username: row.demo_username, password, loginUrl: row.demo_login_url || row.demo_url || null, demoUrl: row.demo_url || null };
}

/* ───────────── public (no auth; tenant resolved by host) ───────────── */
const PUBLIC_COLS = `id, kind, name, tagline, summary, category, industry, client_name, outcome, demo_url, prod_url, tech_stack, docs, screenshots, hero_file_id, hero_url, public_slug`;

export async function publicList(tx: Tx, tenantId: string) {
  return tx.query<Record<string, unknown>>(
    `select ${PUBLIC_COLS} from showcase_items where tenant_id = $1 and is_public and status = 'published' order by featured desc, position, updated_at desc`,
    [tenantId],
  );
}
export async function publicItem(tx: Tx, tenantId: string, slug: string) {
  const row = await tx.one<Record<string, unknown>>(`select ${PUBLIC_COLS} from showcase_items where tenant_id = $1 and public_slug = $2 and is_public and status = 'published'`, [tenantId, slug]);
  if (!row) throw notFound('Not found');
  return row;
}
/** Stream an asset of a public item (validates the file belongs to a public, published item). */
export async function publicAsset(tx: Tx, env: Env, tenantId: string, slug: string, fileId: string) {
  const item = await tx.one<{ id: string }>(`select id from showcase_items where tenant_id = $1 and public_slug = $2 and is_public and status = 'published'`, [tenantId, slug]);
  if (!item) throw notFound('Not found');
  const file = await tx.one<{ storage_key: string; content_type: string; name: string; size_bytes: string }>(
    `select storage_key, content_type, name, size_bytes from files where tenant_id = $1 and id = $2 and object_key = 'showcase' and record_id = $3`,
    [tenantId, fileId, item.id],
  );
  if (!file || !env.FILES) throw notFound('Not found');
  const obj = await env.FILES.get(file.storage_key);
  if (!obj) throw notFound('Not found');
  return { body: obj.body, file };
}
