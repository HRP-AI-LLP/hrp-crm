/**
 * Code submission + review API, mounted at /api/v1. Developers submit here (or via the MCP
 * submit_changes tool); reviewers approve, after which SanchalanOS applies to GitHub. See
 * services/code-submit.ts.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { notFound } from '../lib/errors';
import { aiAllowed, chatProvidersGrant } from '../services/system';
import * as cs from '../services/code-submit';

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

export const codeRoutes = new Hono<AppEnv>()
  .get('/projects/:id/code/settings', async (c) => c.json(await cs.codeSettings(cctx(c), idp(c))))
  .put('/projects/:id/code/settings', async (c) => {
    const b = z.object({ autoMerge: z.boolean() }).parse(await c.req.json());
    return c.json(await cs.setAutoMerge(cctx(c), idp(c), b.autoMerge));
  })
  .get('/projects/:id/code/submissions', async (c) => c.json({ items: await cs.listSubmissions(cctx(c), idp(c), { status: c.req.query('status') || undefined }) }))
  .get('/projects/:id/code/submissions/:sid', async (c) => c.json(await cs.getSubmission(cctx(c), idp(c), idp(c, 'sid'))))
  .post('/projects/:id/code/submissions', async (c) => c.json(await cs.submitChanges(cctx(c), idp(c), cs.submitSchema.parse(await c.req.json())), 201))
  .post('/projects/:id/code/submissions/:sid/review', async (c) => c.json(await cs.reviewSubmission(cctx(c), idp(c), idp(c, 'sid'), cs.reviewSchema.parse(await c.req.json()))));
