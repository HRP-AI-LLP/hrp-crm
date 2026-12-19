/**
 * Code submission + review API, mounted at /api/v1. Developers submit here (or via the MCP
 * submit_changes tool); reviewers approve, after which SanchalanOS applies to GitHub. See
 * services/code-submit.ts.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { notFound } from '../lib/errors';
import { scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import * as cq from '../services/code-quality';
import { aiAllowed, chatProvidersGrant } from '../services/system';
import * as cs from '../services/code-submit';
import * as csearch from '../services/code-search';
import { publishProject } from '../realtime';

const uuid = z.string().uuid();
const idp = (c: { req: { param: (k: string) => string } }, k = 'id') => {
  const v = c.req.param(k);
  if (!uuid.safeParse(v).success) throw notFound();
  return v;
};
const cctx = (c: { env: AppEnv['Bindings']; var: AppEnv['Variables'] }): cs.CodeCtx => ({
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
const rc = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });

export const codeRoutes = new Hono<AppEnv>()
  // the project a project-scoped agent key belongs to (used by the CLI to self-configure)
  .get('/me/code-project', async (c) => {
    const pid = c.var.principal.apiKey?.projectId;
    if (!pid) throw notFound('This key is not tied to a project. Use a project agent key.');
    const p = await c.var.db.tx(scope(c, true), (tx) => tx.one<{ id: string; name: string; work_key: string | null }>(`select id, name, work_key from projects where tenant_id = $1 and id = $2`, [c.var.tenant.id, pid]));
    if (!p) throw notFound('Project not found');
    return c.json({ id: p.id, name: p.name, key: p.work_key });
  })
  .get('/projects/:id/code/settings', async (c) => c.json(await cs.codeSettings(cctx(c), idp(c))))
  .put('/projects/:id/code/settings', async (c) => {
    const b = z.object({ autoMerge: z.boolean() }).parse(await c.req.json());
    return c.json(await cs.setAutoMerge(cctx(c), idp(c), b.autoMerge));
  })
  .get('/projects/:id/code/submissions', async (c) => c.json({ items: await cs.listSubmissions(cctx(c), idp(c), { status: c.req.query('status') || undefined }) }))
  .get('/projects/:id/code/submissions/:sid', async (c) => c.json(await cs.getSubmission(cctx(c), idp(c), idp(c, 'sid'))))
  .post('/projects/:id/code/submissions', async (c) => c.json(await cs.submitChanges(cctx(c), idp(c), cs.submitSchema.parse(await c.req.json())), 201))
  .post('/projects/:id/code/submissions/:sid/review', async (c) => {
    const r = await cs.reviewSubmission(cctx(c), idp(c), idp(c, 'sid'), cs.reviewSchema.parse(await c.req.json()));
    c.executionCtx?.waitUntil?.(publishProject(c.env, c.var.tenant.id, idp(c), 'code'));
    return c.json(r);
  })
  .post('/projects/:id/code/search', async (c) => {
    const b = z.object({ query: z.string().trim().min(1).max(500) }).parse(await c.req.json());
    await cs.assertRepoView(cctx(c), idp(c));
    return c.json({ results: await csearch.searchCode(cctx(c), idp(c), b.query, cctx(c)) });
  })
  .post('/projects/:id/code/index', async (c) => {
    await cs.assertRepoView(cctx(c), idp(c));
    return c.json(await csearch.indexRepoCode(cctx(c), idp(c)));
  })
  .put('/projects/:id/code/upload', async (c) => {
    const body = c.req.raw.body;
    if (!body) throw notFound('No file body');
    const name = c.req.query('path') ?? 'upload.bin';
    const size = Number(c.req.header('content-length') ?? '0');
    return c.json(await cs.stageUpload(cctx(c), idp(c), name, body, size));
  })
  .post('/projects/:id/code/submissions/:sid/autofix', async (c) => {
    const r = await cs.autoFix(cctx(c), idp(c), idp(c, 'sid'));
    c.executionCtx?.waitUntil?.(publishProject(c.env, c.var.tenant.id, idp(c), 'code'));
    return c.json(r);
  })
  // quality gates & security scanners
  .get('/projects/:id/code/policy', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => cq.policy(rc(c, tx), idp(c)))))
  .put('/projects/:id/code/gate', async (c) => { const b = cq.gateSchema.parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => cq.setGate(rc(c, tx), idp(c), b))); })
  .post('/projects/:id/code/scanners', async (c) => { const b = cq.scannerSchema.parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => cq.addScanner(rc(c, tx), c.env, idp(c), b)), 201); })
  .patch('/projects/:id/code/scanners/:sid', async (c) => { const b = cq.scannerSchema.partial().parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => cq.updateScanner(rc(c, tx), c.env, idp(c), idp(c, 'sid'), b))); })
  .delete('/projects/:id/code/scanners/:sid', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => cq.deleteScanner(rc(c, tx), idp(c), idp(c, 'sid')))))
  .post('/projects/:id/code/scanners/:sid/refresh', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => cq.refreshScanner(rc(c, tx), c.env, idp(c), idp(c, 'sid')))))
  .post('/projects/:id/code/scanners/:sid/report', async (c) => { const b = z.object({ status: z.enum(['passed', 'failed', 'error']), report: z.any().optional() }).parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => cq.reportScanner(rc(c, tx), idp(c), idp(c, 'sid'), b))); });
