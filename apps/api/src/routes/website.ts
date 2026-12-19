/**
 * Website continuous-improvement API, mounted at /api/v1. Config, on-demand analysis, findings and
 * promoting findings into improvement work items. See services/website.ts.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { notFound } from '../lib/errors';
import { scope } from '../middleware';
import { projectAccess } from '../services/projects';
import type { RecordCtx } from '../services/records';
import { aiAllowed, chatProvidersGrant } from '../services/system';
import * as web from '../services/website';

const uuid = z.string().uuid();
const DIMS = ['seo', 'performance', 'content', 'accessibility', 'offerings'] as const;
const IMPLS = ['local', 'in_server', 'sanchalan_ai'] as const;

const idp = (c: { req: { param: (k: string) => string } }, k = 'id') => {
  const v = c.req.param(k);
  if (!uuid.safeParse(v).success) throw notFound();
  return v;
};
const wctx = (c: { env: AppEnv['Bindings']; var: AppEnv['Variables'] }): web.WebsiteCtx => ({
  env: c.env,
  db: c.var.db,
  tenantId: c.var.tenant.id,
  userId: c.var.principal.user.id,
  requestId: c.var.requestId,
  meta: c.var.meta,
  builtinAi: aiAllowed(c.var.principal),
  builtinAiProviders: chatProvidersGrant(c.var.principal),
  sessionId: c.var.principal.sessionId,
  principal: c.var.principal,
});
const rctx = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });
const assertAccess = (c: { var: AppEnv['Variables'] }, projectId: string, need: 'view' | 'member') => c.var.db.tx(scope(c, true), (tx) => projectAccess(rctx(c, tx), projectId, need));

export const websiteRoutes = new Hono<AppEnv>()
  .get('/projects/:id/website/config', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'view');
    return c.json({ config: await web.getConfig(wctx(c), pid), implementers: IMPLS, dimensions: DIMS });
  })
  .put('/projects/:id/website/config', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'member');
    return c.json({ config: await web.saveConfig(wctx(c), pid, await c.req.json()) });
  })
  .post('/projects/:id/website/audits', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'member');
    const b = z.object({ url: z.string().trim().url().optional(), dimensions: z.array(z.enum(DIMS)).optional() }).parse(await c.req.json().catch(() => ({})));
    return c.json(await web.runAudit(wctx(c), pid, b));
  })
  .get('/projects/:id/website/audits', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'view');
    return c.json({ items: await web.listAudits(wctx(c), pid) });
  })
  .get('/projects/:id/website/audits/:aid', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'view');
    return c.json(await web.getAudit(wctx(c), pid, idp(c, 'aid')));
  })
  .post('/projects/:id/website/findings/promote', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'member');
    const b = z.object({ findingIds: z.array(uuid).min(1).max(50), implementer: z.enum(IMPLS).optional(), assignee: uuid.nullable().optional() }).parse(await c.req.json());
    return c.json(await web.promoteFindings(wctx(c), pid, b));
  })
  .post('/projects/:id/website/findings/:fid/dismiss', async (c) => {
    const pid = idp(c);
    await assertAccess(c, pid, 'member');
    return c.json(await web.dismissFinding(wctx(c), pid, idp(c, 'fid')));
  });
