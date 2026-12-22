/**
 * Showcase: in-house PRODUCT catalogue and CLIENT-PROJECT portfolio. Items carry marketing detail,
 * demo/production URLs, documents (uploaded files and/or links) and screenshots. Managers create and
 * publish them; any signed-in user can browse published items; an item can be made public via a
 * shareable slug (served, with its assets, by the public routes without a login).
 */
import { z } from 'zod';
import { hasAdmin } from '@synapse/shared';
import type { TenantMeta } from '@synapse/shared';
import type { Env, Principal } from '../env';
import type { Tx } from '../lib/db';
import { ApiError, forbidden, notFound } from '../lib/errors';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { saveFile, signedFileUrl } from './files';
import { type AiCtx, guardedChat } from './ai/features';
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

export const canManage = (p: Principal) =>
  // The showcase is a public-facing marketing/portfolio surface. Only the workspace owner or an admin
  // of a marketing-facing area may edit it, set demo logins, publish, or mint public links. A sales
  // manager/rep (records admin, no marketing setup) is a viewer: read-only cards, no credentials.
  p.user.isOwner || ['insights', 'marketing'].some((a) => hasAdmin(p.permissions, a));
const requireManage = (p: Principal) => { if (!canManage(p)) throw forbidden('Only a manager can edit the showcase.'); };

/** Context for AI-assisted enrichment (doc generation) — the chat side plus a manager principal. */
export type ShowcaseCtx = AiCtx & { principal: Principal; meta: TenantMeta };

const COLS = `id, kind, name, tagline, summary, category, industry, client_name, outcome, status, featured, demo_url, prod_url, repo_url, tech_stack, docs, screenshots, hero_file_id, hero_url, project_id, is_public, public_slug, position, created_at, updated_at, demo_username, demo_workspace, demo_login_url, demo_prelogin, (demo_password_enc is not null) as has_demo_credentials`;

export async function list(ctx: RecordCtx, kind?: string) {
  const manager = canManage(ctx.principal);
  const rows = await ctx.tx.query<Record<string, unknown>>(
    `select ${COLS} from showcase_items where tenant_id = $1 ${kind ? 'and kind = $2' : ''} ${manager ? '' : "and status = 'published'"} order by featured desc, position, updated_at desc`,
    kind ? [ctx.tenantId, kind] : [ctx.tenantId],
  );
  return { items: rows, canManage: manager };
}

export async function getOne(ctx: RecordCtx, id: string) {
  const row = await ctx.tx.one<Record<string, unknown>>(`select ${COLS} from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!row) throw notFound('Showcase item not found');
  if (row.status !== 'published' && !canManage(ctx.principal)) throw notFound('Showcase item not found');
  return row;
}

export async function create(ctx: RecordCtx, input: z.infer<typeof createSchema>) {
  requireManage(ctx.principal);
  const row = await ctx.tx.one<{ id: string }>(
    `insert into showcase_items (tenant_id, kind, name, tagline, summary, category, industry, client_name, outcome, demo_url, prod_url, repo_url, tech_stack, project_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
    [ctx.tenantId, input.kind, input.name, input.tagline ?? null, input.summary ?? null, input.category ?? null, input.industry ?? null, input.clientName ?? null, input.outcome ?? null,
     input.demoUrl ?? null, input.prodUrl ?? null, input.repoUrl ?? null, JSON.stringify(input.techStack ?? []), input.projectId ?? null],
  );
  return getOne(ctx, row!.id);
}

export async function update(ctx: RecordCtx, id: string, p: z.infer<typeof updateSchema>) {
  requireManage(ctx.principal);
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
  requireManage(ctx.principal);
  const r = await ctx.tx.query(`delete from showcase_items where tenant_id = $1 and id = $2 returning id`, [ctx.tenantId, id]);
  if (!r.length) throw notFound('Showcase item not found');
  return { ok: true };
}

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'item';

export async function setPublic(ctx: RecordCtx, id: string, on: boolean) {
  requireManage(ctx.principal);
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
  requireManage(ctx.principal);
  const item = await ctx.tx.one<{ id: string }>(`select id from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!item) throw notFound('Showcase item not found');
  const saved = await saveFile(ctx, env, { objectKey: 'showcase', recordId: id, name, bytes }, { system: true });
  return { fileId: saved.id, name: saved.name };
}

/* ───────────── demo credentials (admin-managed; login for any showcase user) ───────────── */

export const demoSchema = z.object({
  username: z.string().trim().max(200).nullish(),
  workspace: z.string().trim().max(200).nullish(),
  password: z.string().max(400).optional(), // undefined = keep existing, '' / null = clear, else set
  loginUrl: z.string().trim().max(2000).nullish(),
  prelogin: z.boolean().optional(), // login URL signs in directly (magic link) — skip the form during capture
});

/** Set/clear a showcase item's demo login (admin only). Password is encrypted at rest. */
export async function setDemo(ctx: RecordCtx, env: Env, id: string, input: z.infer<typeof demoSchema>) {
  requireManage(ctx.principal);
  const item = await ctx.tx.one<{ id: string }>(`select id from showcase_items where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!item) throw notFound('Showcase item not found');
  const sets: string[] = ['demo_username = $3', 'demo_login_url = $4', 'demo_workspace = $5', 'demo_prelogin = $6'];
  const vals: unknown[] = [ctx.tenantId, id, input.username ?? null, input.loginUrl ?? null, input.workspace ?? null, input.prelogin ?? false];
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
  const row = await ctx.tx.one<{ status: string; demo_username: string | null; demo_workspace: string | null; demo_password_enc: string | null; demo_login_url: string | null; demo_url: string | null; demo_prelogin: boolean | null }>(
    `select status, demo_username, demo_workspace, demo_password_enc, demo_login_url, demo_url, demo_prelogin from showcase_items where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id],
  );
  if (!row) throw notFound('Showcase item not found');
  if (row.status !== 'published' && !canManage(ctx.principal)) throw notFound('Showcase item not found');
  if (!row.demo_username && !row.demo_password_enc) throw notFound('No demo login is set for this item');
  let password: string | null = null;
  if (row.demo_password_enc && env.DATA_ENCRYPTION_KEY) {
    try {
      password = await decryptSecret(env.DATA_ENCRYPTION_KEY, row.demo_password_enc, ctx.tenantId);
    } catch {
      password = null;
    }
  }
  return { username: row.demo_username, workspace: row.demo_workspace, password, loginUrl: row.demo_login_url || row.demo_url || null, demoUrl: row.demo_url || null, prelogin: !!row.demo_prelogin };
}

/** Add signed, no-auth URLs for an item's file-backed assets so <img>/<a> work without a bearer
 *  token: hero_src for the hero, src on each screenshot, href on each document. External/data URLs
 *  pass through unchanged. */
export async function withAssetLinks(env: Env, tenantId: string, row: Record<string, unknown>, manager = true): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = { ...row };
  if (!manager) { delete out.repo_url; delete out.demo_username; }
  if (row.hero_file_id) out.hero_src = await signedFileUrl(env, tenantId, String(row.hero_file_id), true);
  else if (row.hero_url) out.hero_src = row.hero_url;
  const shots = Array.isArray(row.screenshots) ? (row.screenshots as Record<string, unknown>[]) : [];
  out.screenshots = await Promise.all(shots.map(async (sh) => ({ ...sh, src: sh.fileId ? await signedFileUrl(env, tenantId, String(sh.fileId), true) : sh.url })));
  const docs = Array.isArray(row.docs) ? (row.docs as Record<string, unknown>[]) : [];
  out.docs = await Promise.all(docs.map(async (d) => ({ ...d, href: d.fileId ? await signedFileUrl(env, tenantId, String(d.fileId), true) : d.url })));
  return out;
}

/* ───────────── AI enrichment: branded hero + auto-generated documents ───────────── */

const xml = (t: string) => String(t ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]!);

/** A clean, original branded hero image (SVG) built from the item's own name/tagline — no external art. */
function heroSvg(name: string, tagline: string | null, category: string | null): string {
  const title = xml(name).slice(0, 60);
  const sub = xml(tagline ?? category ?? '').slice(0, 110);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${title}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0a2540"/><stop offset="0.55" stop-color="#0e4a7b"/><stop offset="1" stop-color="#0891b2"/>
    </linearGradient>
    <pattern id="grid" width="48" height="48" patternUnits="userSpaceOnUse">
      <path d="M48 0H0V48" fill="none" stroke="#ffffff" stroke-opacity="0.06"/>
    </pattern>
  </defs>
  <rect width="1200" height="630" fill="url(#g)"/>
  <rect width="1200" height="630" fill="url(#grid)"/>
  <text x="80" y="300" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="74" font-weight="800" fill="#ffffff">${title}</text>
  <text x="82" y="366" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="30" font-weight="400" fill="#cfe8f5">${sub}</text>
  <text x="82" y="560" font-family="Inter, Segoe UI, Arial, sans-serif" font-size="22" font-weight="600" fill="#7fd4ec" letter-spacing="2">HRP AI LLP</text>
</svg>`;
}

const genSchema = z.object({ hero: z.boolean().optional(), docs: z.boolean().optional(), analyze: z.boolean().optional() });

/** Auto-enrich a showcase item: generate a branded hero image and AI marketing documents, and map
 *  them to the item. Manager only. Best-effort per part; returns the refreshed item. */
export async function generate(ctx: ShowcaseCtx, id: string, opts: z.infer<typeof genSchema> = {}) {
  requireManage(ctx.principal);
  const doHero = opts.hero !== false;
  const doDocs = opts.docs !== false;
  const item = await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId, readOnly: true }, (tx) =>
    tx.one<{ id: string; name: string; tagline: string | null; summary: string | null; category: string | null; industry: string | null; docs: unknown; demo_url: string | null; prod_url: string | null }>(
      `select id, name, tagline, summary, category, industry, docs, demo_url, prod_url from showcase_items where tenant_id = $1 and id = $2`,
      [ctx.tenantId, id],
    ),
  );
  if (!item) throw notFound('Showcase item not found');
  const rctx = (tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: ctx.meta, principal: ctx.principal, tenantId: ctx.tenantId });

  // Live capture via Cloudflare Browser Rendering when the BROWSER binding is configured: logs in with
  // the stored demo credentials, saves full-page screenshots + a recorded GIF as hero/screenshots, and
  // returns the rendered page text for richer analysis. Best-effort; falls back to the free path.
  let liveText = '';
  let captured = false;
  let capture: { screenshots: number; gif: boolean; loggedIn: boolean; note: string } | null = null;
  if (ctx.env.BROWSER && opts.analyze !== false && (item.demo_url || item.prod_url)) {
    try {
      const mod = await import('./showcase-capture');
      const r = await mod.captureLive(ctx, id);
      liveText = r.text || '';
      captured = r.screenshots > 0;
      capture = { screenshots: r.screenshots, gif: r.gif, loggedIn: r.loggedIn, note: r.note };
    } catch {
      /* Browser Rendering unavailable or the site blocked it — fall back to the free path */
    }
  }

  // Analyse the live URL (best-effort, no browser): fetch the page shell + meta and let the LLM fill
  // any BLANK fields. SPAs behind a login expose only title/meta here — screenshots/credentialed
  // analysis need a headless browser (see buildShowcase docs), so we never overwrite what's set.
  if (opts.analyze !== false) {
    const url = item.demo_url || item.prod_url;
    const blanks = !item.tagline || !item.summary || !item.category || !item.industry;
    if (url && (blanks || liveText)) {
      try {
        let meta: Record<string, string> = { title: item.name };
        if (!liveText) {
          const res = await fetch(url, { headers: { 'user-agent': 'SanchalanOS-Showcase/1.0' }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
          const html = (await res.text()).slice(0, 12000);
          const pick = (re: RegExp) => (html.match(re)?.[1] ?? '').trim();
          meta = {
            title: pick(/<title[^>]*>([^<]+)<\/title>/i) || item.name,
            description: pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) || pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i),
            ogTitle: pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i),
            keywords: pick(/<meta[^>]+name=["']keywords["'][^>]+content=["']([^"']+)["']/i),
          };
        }
        const gen = await guardedChat(ctx, {
          task: 'sdlc_document', containsPii: false, maxTokens: 700, json: true,
          messages: [
            { role: 'system', content: 'You are analysing a software product/project for a showcase. From its current name, page metadata and (when available) the rendered page text from across its screens, infer the best showcase fields. Return STRICT JSON {"name":string,"tagline":string,"summary":string,"category":string,"industry":string}. name = a clean product name; tagline <= 160 chars; summary = 2-4 sentence description of what it does and who it is for; category and industry = a few words each. Be factual — base everything on what is given; do not invent metrics, prices, customers or integrations you cannot see.' },
            { role: 'user', content: JSON.stringify({ name: item.name, url, meta, pageText: liveText ? liveText.slice(0, 6000) : undefined }) },
          ],
        });
        const j = JSON.parse(gen.text.slice(gen.text.indexOf('{'), gen.text.lastIndexOf('}') + 1)) as Record<string, string>;
        // When we actually analysed the live product (liveText) we update even fields that were set,
        // so the AI can suggest a better name/tagline/etc.; with only thin meta we just fill blanks.
        const overwrite = !!liveText;
        const cap = (col: string) => (col === 'summary' ? 20000 : col === 'name' ? 200 : col === 'tagline' ? 300 : 80);
        const sets: string[] = [];
        const vals: unknown[] = [ctx.tenantId, id];
        const val = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
        const fill = (col: string, cur: string | null, v: unknown) => { const t = val(v); if (t && (overwrite || !cur)) { sets.push(`${col} = $${vals.length + 1}`); vals.push(t.slice(0, cap(col))); } };
        fill('name', item.name, j.name);
        fill('tagline', item.tagline, j.tagline);
        fill('summary', item.summary, j.summary);
        fill('category', item.category, j.category);
        fill('industry', item.industry, j.industry);
        if (sets.length) {
          sets.push('updated_at = now()');
          await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId }, (tx) => tx.query(`update showcase_items set ${sets.join(', ')} where tenant_id = $1 and id = $2`, vals));
          // reflect for the hero/docs below
          if (val(j.name) && (overwrite || !item.name)) item.name = val(j.name).slice(0, 200);
          if (val(j.tagline) && (overwrite || !item.tagline)) item.tagline = val(j.tagline);
          if (val(j.category) && (overwrite || !item.category)) item.category = val(j.category);
          if (val(j.summary) && (overwrite || !item.summary)) item.summary = val(j.summary);
          if (val(j.industry) && (overwrite || !item.industry)) item.industry = val(j.industry);
        }
      } catch {
        /* URL unreachable or blocked — skip analysis, keep generating the rest */
      }
    }
  }

  if (doHero && !captured) {
    const svg = heroSvg(item.name, item.tagline, item.category);
    const dataUrl = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(svg)))}`;
    await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId }, (tx) =>
      tx.query(`update showcase_items set hero_url = $3, hero_file_id = null, updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, id, dataUrl]));
  }

  if (doDocs) {
    let generated: { label: string; markdown: string }[] = [];
    try {
      const res = await guardedChat(ctx, {
        task: 'sdlc_document',
        containsPii: false,
        maxTokens: 2600,
        json: true,
        messages: [
          { role: 'system', content: 'You write concise, factual enablement documents for a software product showcase. Return STRICT JSON only: {"docs":[{"label":string,"markdown":string}]} with exactly three entries whose labels are "One-pager", "Feature overview" and "FAQ". Base every claim on the product details given — do not invent metrics, prices, customers or integrations. Keep each document under ~450 words.' },
          { role: 'user', content: JSON.stringify({ name: item.name, tagline: item.tagline, category: item.category, industry: item.industry, summary: item.summary, pageText: liveText ? liveText.slice(0, 6000) : undefined }) },
        ],
      });
      const parsed = JSON.parse(res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1)) as { docs?: { label?: string; markdown?: string }[] };
      generated = (parsed.docs ?? []).filter((d) => d.label && d.markdown).map((d) => ({ label: String(d.label).slice(0, 120), markdown: String(d.markdown) })).slice(0, 5);
    } catch {
      /* leave generated empty — hero/other parts still apply */
    }
    if (generated.length) {
      const genLabels = new Set(generated.map((d) => d.label));
      const newDocs: { label: string; kind: string; fileId: string; auto: boolean }[] = [];
      await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId }, async (tx) => {
        for (const d of generated) {
          const safe = d.markdown.replace(/<(script|iframe|svg|html)/gi, '< $1');
          const saved = await saveFile(rctx(tx), ctx.env, { objectKey: 'showcase', recordId: id, name: `${slugify(item.name)}-${slugify(d.label)}.txt`, bytes: new TextEncoder().encode(safe) }, { system: true });
          newDocs.push({ label: d.label, kind: 'file', fileId: saved.id, auto: true });
        }
        // drop previously auto-generated docs (and any with the same generated labels) so re-runs replace, not pile up
        const existing = (Array.isArray(item.docs) ? (item.docs as Record<string, unknown>[]) : []).filter((d) => !(d && (d.auto || genLabels.has(String(d.label)))));
        await tx.query(`update showcase_items set docs = $3, updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, id, JSON.stringify([...existing, ...newDocs])]);
      });
    }
  }

  const finalItem = await ctx.db.tx({ tenantId: ctx.tenantId, userId: ctx.userId, readOnly: true }, (tx) => getOne(rctx(tx), id));
  return capture ? { ...finalItem, _capture: capture } : finalItem;
}

/* ───────────── public (no auth; tenant resolved by host) ───────────── */
const PUBLIC_COLS = `id, kind, name, tagline, summary, category, industry, client_name, outcome, demo_url, prod_url, tech_stack, docs, screenshots, hero_file_id, hero_url, public_slug`;

export async function publicList(tx: Tx, tenantId: string, kind?: string) {
  const k = kind === 'product' || kind === 'client_project' ? kind : null;
  return tx.query<Record<string, unknown>>(
    `select ${PUBLIC_COLS} from showcase_items where tenant_id = $1 and is_public and status = 'published'${k ? ' and kind = $2' : ''} order by featured desc, position, updated_at desc`,
    k ? [tenantId, k] : [tenantId],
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
