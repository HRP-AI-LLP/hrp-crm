/**
 * Website — continuous improvement. A project of category "website" points at a live site (and,
 * via the IT suite, a GitHub repo). On demand we fetch the site, run lightweight heuristics
 * (SEO / performance / accessibility / best-practices signals), cross-reference how well it
 * showcases the workspace's own offerings (SaaS products, client projects, consultancies, custom
 * solutions from the Showcase module), and ask the project's AI to score it and produce prioritised
 * findings. Findings can be promoted into improvement work items that a local agent (via the
 * Sanchalan MCP), the in-server coder, or SanchalanAI then implements. No changes are made to the
 * site here — this only reads it and files a backlog.
 */
import type { TenantMeta } from '@synapse/shared';
import { z } from 'zod';
import type { Principal } from '../env';
import type { Tx } from '../lib/db';
import { badRequest, notFound } from '../lib/errors';
import { type AiCtx, guardedChat } from './ai/features';
import { createItem } from './it/work';

export type WebsiteCtx = AiCtx & { principal: Principal; meta: TenantMeta };

export const DIMENSIONS = ['seo', 'performance', 'content', 'accessibility', 'offerings'] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export const IMPLEMENTERS = ['local', 'in_server', 'sanchalan_ai'] as const;
export type Implementer = (typeof IMPLEMENTERS)[number];

export const websiteConfigSchema = z.object({
  urls: z.array(z.string().trim().url()).min(1).max(10),
  defaultImplementer: z.enum(IMPLEMENTERS).default('local'),
  dimensions: z.array(z.enum(DIMENSIONS)).min(1).default([...DIMENSIONS]),
  notes: z.string().trim().max(4000).optional(),
});
export type WebsiteConfig = z.infer<typeof websiteConfigSchema>;

const sc = (ctx: WebsiteCtx, readOnly = false) => ({ tenantId: ctx.tenantId, userId: ctx.userId, requestId: ctx.requestId ?? null, readOnly });
const rctx = (ctx: WebsiteCtx, tx: Tx) => ({ tx, meta: ctx.meta, principal: ctx.principal, tenantId: ctx.tenantId });

async function loadProject(ctx: WebsiteCtx, projectId: string) {
  const p = await ctx.db.tx(sc(ctx, true), (tx) =>
    tx.one<{ id: string; name: string; website: WebsiteConfig | null; project_type: string | null }>(
      `select id, name, website, project_type from projects where tenant_id = $1 and id = $2 and deleted_at is null`,
      [ctx.tenantId, projectId],
    ),
  );
  if (!p) throw notFound('Project not found');
  return p;
}

export async function getConfig(ctx: WebsiteCtx, projectId: string): Promise<WebsiteConfig | null> {
  const p = await loadProject(ctx, projectId);
  return p.website ?? null;
}

export async function saveConfig(ctx: WebsiteCtx, projectId: string, input: unknown): Promise<WebsiteConfig> {
  const cfg = websiteConfigSchema.parse(input);
  await ctx.db.tx(sc(ctx), (tx) =>
    tx.query(
      `update projects set website = $3, project_type = case when project_type is null or project_type = 'other' then 'website' else project_type end, updated_at = now()
         where tenant_id = $1 and id = $2`,
      [ctx.tenantId, projectId, JSON.stringify(cfg)],
    ),
  );
  return cfg;
}

// ───────────────────────── heuristics ─────────────────────────

interface Signals {
  url: string;
  status: number;
  bytes: number;
  title: string | null;
  metaDescription: string | null;
  h1Count: number;
  canonical: boolean;
  viewport: boolean;
  htmlLang: string | null;
  ogTitle: boolean;
  ogImage: boolean;
  robotsMeta: string | null;
  structuredData: boolean;
  scriptCount: number;
  stylesheetCount: number;
  imgCount: number;
  imgMissingAlt: number;
  https: boolean;
  textSnippet: string;
  mentionsOffering: string[];
  missingOffering: string[];
}

const attr = (tag: string, name: string): string | null => new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(tag)?.[1] ?? null;

async function fetchSignals(url: string, offerings: { name: string; prodUrl: string | null }[]): Promise<Signals> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'user-agent': 'SanchalanOS-Website-Audit/1.0', accept: 'text/html' }, redirect: 'follow' });
  } catch (e) {
    throw badRequest(`Could not reach ${url}: ${(e as Error).message}`);
  }
  const html = (await res.text()).slice(0, 600_000);
  const lower = html.toLowerCase();
  const head = html.slice(0, 200_000);
  const take = (re: RegExp) => re.exec(html)?.[1]?.trim() ?? null;
  const metaTag = (name: string) => {
    const m = new RegExp(`<meta[^>]+name\\s*=\\s*["']${name}["'][^>]*>`, 'i').exec(head);
    return m ? attr(m[0], 'content') : null;
  };
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const imgs = head.match(/<img\b[^>]*>/gi) ?? [];
  const mentions = offerings.filter((o) => (o.name && lower.includes(o.name.toLowerCase())) || (o.prodUrl && lower.includes(o.prodUrl.replace(/^https?:\/\//, '').toLowerCase())));
  const mentionNames = new Set(mentions.map((m) => m.name));
  return {
    url,
    status: res.status,
    bytes: html.length,
    title: take(/<title[^>]*>([^<]*)<\/title>/i),
    metaDescription: metaTag('description'),
    h1Count: (head.match(/<h1\b/gi) ?? []).length,
    canonical: /<link[^>]+rel\s*=\s*["']canonical["']/i.test(head),
    viewport: /<meta[^>]+name\s*=\s*["']viewport["']/i.test(head),
    htmlLang: (() => { const m = /<html\b[^>]*>/i.exec(head); return m ? attr(m[0], 'lang') : null; })(),
    ogTitle: /property\s*=\s*["']og:title["']/i.test(head),
    ogImage: /property\s*=\s*["']og:image["']/i.test(head),
    robotsMeta: metaTag('robots'),
    structuredData: /application\/ld\+json/i.test(html),
    scriptCount: (html.match(/<script\b/gi) ?? []).length,
    stylesheetCount: (head.match(/<link[^>]+rel\s*=\s*["']stylesheet["']/gi) ?? []).length,
    imgCount: imgs.length,
    imgMissingAlt: imgs.filter((t) => !/\balt\s*=/.test(t)).length,
    https: url.startsWith('https://'),
    textSnippet: text.slice(0, 4000),
    mentionsOffering: [...mentionNames],
    missingOffering: offerings.map((o) => o.name).filter((n) => !mentionNames.has(n)),
  };
}

// ───────────────────────── audit ─────────────────────────

interface Finding {
  dimension: Dimension;
  severity: 'low' | 'medium' | 'high' | 'critical';
  title: string;
  detail?: string;
  recommendation?: string;
  effort?: 'xs' | 's' | 'm' | 'l' | 'xl';
}

export async function runAudit(ctx: WebsiteCtx, projectId: string, opts: { url?: string; dimensions?: Dimension[] } = {}) {
  const project = await loadProject(ctx, projectId);
  const cfg = project.website;
  const url = (opts.url || cfg?.urls?.[0] || '').trim();
  if (!url) throw badRequest('Set the website URL first (Website tab → Configure).');
  const dims = (opts.dimensions && opts.dimensions.length ? opts.dimensions : cfg?.dimensions) ?? [...DIMENSIONS];

  const offerings = await ctx.db.tx(sc(ctx, true), (tx) =>
    tx.query<{ name: string; kind: string; tagline: string | null; prod_url: string | null; status: string }>(
      `select name, kind, tagline, prod_url, status from showcase_items where tenant_id = $1 and status = 'published' order by kind, position limit 100`,
      [ctx.tenantId],
    ),
  );
  const offeringList = offerings.map((o) => ({ name: o.name, prodUrl: o.prod_url }));
  const signals = await fetchSignals(url, offeringList);

  const sys =
    'You are a senior web consultant auditing a company website for continuous improvement. Judge it against current (latest) web standards, SEO best practice, Core Web Vitals, accessibility (WCAG), and modern conversion/content trends. ' +
    'You are also given the company\'s own offerings (SaaS products, client projects, consultancies, custom solutions); assess how well the site presents and showcases them. ' +
    'Return STRICT JSON only: {"summary": string, "scores": {"seo": 0-100, "performance": 0-100, "content": 0-100, "accessibility": 0-100, "offerings": 0-100}, "findings": [{"dimension": "seo|performance|content|accessibility|offerings", "severity": "low|medium|high|critical", "title": string, "detail": string, "recommendation": string, "effort": "xs|s|m|l|xl"}]}. ' +
    'Only include the requested dimensions. Give concrete, implementable recommendations an engineer can act on. 4–12 findings, most impactful first.';
  const payload = {
    url: signals.url,
    requestedDimensions: dims,
    signals: {
      httpStatus: signals.status, httpsBytes: signals.bytes, title: signals.title, metaDescription: signals.metaDescription,
      h1Count: signals.h1Count, canonical: signals.canonical, viewport: signals.viewport, htmlLang: signals.htmlLang,
      openGraph: { title: signals.ogTitle, image: signals.ogImage }, robotsMeta: signals.robotsMeta, structuredData: signals.structuredData,
      scriptCount: signals.scriptCount, stylesheetCount: signals.stylesheetCount, imageCount: signals.imgCount,
      imagesMissingAlt: signals.imgMissingAlt, https: signals.https,
    },
    offerings: offerings.map((o) => ({ name: o.name, type: o.kind, tagline: o.tagline, url: o.prod_url })),
    offeringsMentionedOnPage: signals.mentionsOffering,
    offeringsNotFoundOnPage: signals.missingOffering,
    pageTextExcerpt: signals.textSnippet,
    extraNotes: cfg?.notes ?? null,
  };

  let parsed: { summary?: string; scores?: Record<string, number>; findings?: Finding[] };
  try {
    const res = await guardedChat(ctx, {
      task: 'website_audit',
      json: true,
      containsPii: false,
      maxTokens: 2200,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: `Audit this website. Data:\n${JSON.stringify(payload)}` },
      ],
    });
    parsed = JSON.parse(res.text.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim());
  } catch (e) {
    const saved = await ctx.db.tx(sc(ctx), (tx) =>
      tx.one<{ id: string }>(
        `insert into website_audits (tenant_id, project_id, url, status, error, dimensions) values ($1,$2,$3,'failed',$4,$5) returning id`,
        [ctx.tenantId, projectId, url, (e as Error).message.slice(0, 500), JSON.stringify(dims)],
      ),
    );
    throw badRequest(`The analysis could not be completed (${(e as Error).message.slice(0, 160)}). Audit ${saved?.id ?? ''} recorded as failed.`);
  }

  const findings = (parsed.findings ?? []).filter((f) => DIMENSIONS.includes(f.dimension)).slice(0, 30);
  const auditId = await ctx.db.tx(sc(ctx), async (tx) => {
    const a = await tx.one<{ id: string }>(
      `insert into website_audits (tenant_id, project_id, url, status, scores, summary, dimensions) values ($1,$2,$3,'done',$4,$5,$6) returning id`,
      [ctx.tenantId, projectId, url, JSON.stringify(parsed.scores ?? {}), parsed.summary ?? null, JSON.stringify(dims)],
    );
    for (const f of findings) {
      await tx.query(
        `insert into website_findings (tenant_id, audit_id, project_id, dimension, severity, title, detail, recommendation, effort)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [ctx.tenantId, a!.id, projectId, f.dimension, ['low', 'medium', 'high', 'critical'].includes(f.severity) ? f.severity : 'medium', String(f.title).slice(0, 300), f.detail ?? null, f.recommendation ?? null, ['xs', 's', 'm', 'l', 'xl'].includes(f.effort ?? '') ? f.effort : null],
      );
    }
    return a!.id;
  });
  return getAudit(ctx, projectId, auditId);
}

export async function listAudits(ctx: WebsiteCtx, projectId: string) {
  return ctx.db.tx(sc(ctx, true), (tx) =>
    tx.query(
      `select a.id, a.url, a.status, a.scores, a.summary, a.dimensions, a.created_at,
              (select count(*) from website_findings f where f.tenant_id = a.tenant_id and f.audit_id = a.id)::int as findings,
              (select count(*) from website_findings f where f.tenant_id = a.tenant_id and f.audit_id = a.id and f.work_item_id is not null)::int as planned
         from website_audits a where a.tenant_id = $1 and a.project_id = $2 order by a.created_at desc limit 50`,
      [ctx.tenantId, projectId],
    ),
  );
}

export async function getAudit(ctx: WebsiteCtx, projectId: string, auditId: string) {
  return ctx.db.tx(sc(ctx, true), async (tx) => {
    const audit = await tx.one(`select id, url, status, scores, summary, error, dimensions, created_at from website_audits where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, auditId]);
    if (!audit) throw notFound('Audit not found');
    const findings = await tx.query(
      `select id, dimension, severity, title, detail, recommendation, effort, status, work_item_id from website_findings where tenant_id = $1 and audit_id = $2
        order by case severity when 'critical' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, created_at`,
      [ctx.tenantId, auditId],
    );
    return { audit, findings };
  });
}

const SEV_PRIORITY: Record<string, 'urgent' | 'high' | 'medium' | 'low'> = { critical: 'urgent', high: 'high', medium: 'medium', low: 'low' };

/** Turn chosen findings into improvement work items, tagged for the chosen implementer. */
export async function promoteFindings(ctx: WebsiteCtx, projectId: string, input: { findingIds: string[]; implementer?: Implementer; assignee?: string | null }) {
  const cfg = (await loadProject(ctx, projectId)).website;
  const implementer: Implementer = input.implementer ?? cfg?.defaultImplementer ?? 'local';
  const created: { findingId: string; key: string }[] = [];
  for (const fid of input.findingIds.slice(0, 50)) {
    const f = await ctx.db.tx(sc(ctx, true), (tx) =>
      tx.one<{ id: string; dimension: string; severity: string; title: string; detail: string | null; recommendation: string | null; effort: string | null; work_item_id: string | null }>(
        `select id, dimension, severity, title, detail, recommendation, effort, work_item_id from website_findings where tenant_id = $1 and project_id = $2 and id = $3`,
        [ctx.tenantId, projectId, fid],
      ),
    );
    if (!f || f.work_item_id) continue;
    const description = [f.detail, f.recommendation ? `\n**Recommendation**\n${f.recommendation}` : '', `\n\n_Website improvement · ${f.dimension} · from site audit._`].filter(Boolean).join('\n');
    const item = await ctx.db.tx(sc(ctx), (tx) =>
      createItem(rctx(ctx, tx), projectId, {
        name: f.title.slice(0, 300),
        workType: 'task',
        description,
        priority: SEV_PRIORITY[f.severity] ?? 'medium',
        assignees: input.assignee ? [input.assignee] : [],
        tags: ['website', `dim-${f.dimension}`, `impl-${implementer}`],
        custom: { websiteFindingId: f.id, websiteImplementer: implementer },
      }),
    );
    await ctx.db.tx(sc(ctx), (tx) =>
      tx.query(`update website_findings set work_item_id = $3, status = 'planned' where tenant_id = $1 and id = $2`, [ctx.tenantId, f.id, item.id]),
    );
    created.push({ findingId: f.id, key: item.key });
  }
  return { created, implementer };
}

export async function dismissFinding(ctx: WebsiteCtx, projectId: string, findingId: string) {
  const r = await ctx.db.tx(sc(ctx), (tx) =>
    tx.query(`update website_findings set status = 'dismissed' where tenant_id = $1 and project_id = $2 and id = $3 and work_item_id is null returning id`, [ctx.tenantId, projectId, findingId]),
  );
  if (!r.length) throw notFound('Finding not found (or already planned)');
  return { ok: true };
}
