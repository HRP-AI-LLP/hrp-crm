/** Showcase: in-house product catalogue + client-project portfolio (any signed-in user reads; managers edit). */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import * as sc from '../services/showcase';

const rctx = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });
const uuid = z.string().uuid();

export const showcaseRoutes = new Hono<AppEnv>()
  .get('/showcase', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => sc.list(rctx(c, tx), c.req.query('kind') || undefined))))
  .get('/showcase/:id', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => sc.getOne(rctx(c, tx), uuid.parse(c.req.param('id'))))))
  .post('/showcase', async (c) => { const b = sc.createSchema.parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => sc.create(rctx(c, tx), b)), 201); })
  .patch('/showcase/:id', async (c) => { const b = sc.updateSchema.parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => sc.update(rctx(c, tx), uuid.parse(c.req.param('id')), b))); })
  .delete('/showcase/:id', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => sc.remove(rctx(c, tx), uuid.parse(c.req.param('id'))))))
  .post('/showcase/:id/public', async (c) => { const b = z.object({ on: z.boolean() }).parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => sc.setPublic(rctx(c, tx), uuid.parse(c.req.param('id')), b.on))); })
  .put('/showcase/:id/demo', async (c) => { const b = sc.demoSchema.parse(await c.req.json()); return c.json(await c.var.db.tx(scope(c), (tx) => sc.setDemo(rctx(c, tx), c.env, uuid.parse(c.req.param('id')), b))); })
  .get('/showcase/:id/demo-login', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => sc.demoLogin(rctx(c, tx), c.env, uuid.parse(c.req.param('id'))))))
  .post('/showcase/:id/files', async (c) => {
    const name = z.string().trim().min(1).max(255).parse(c.req.query('name'));
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) return c.json({ error: { message: 'Empty file' } }, 400);
    return c.json(await c.var.db.tx(scope(c), (tx) => sc.uploadAsset(rctx(c, tx), c.env, uuid.parse(c.req.param('id')), name, bytes)), 201);
  });
