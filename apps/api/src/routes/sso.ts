/** Admin management of workforce SSO connections (/api/v1, authenticated staff). */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { notFound } from '../lib/errors';
import { scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import { createSsoConnection, deleteSsoConnection, listSsoConnections, updateSsoConnection } from '../services/sso';

const uuid = z.string().uuid();
const rctx = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });
const qUuid = (c: { req: { param: (k: string) => string } }) => {
  const v = c.req.param('id');
  if (!uuid.safeParse(v).success) throw notFound();
  return v;
};
const body = z.object({
  label: z.string().trim().min(1).max(80),
  protocol: z.enum(['oidc', 'saml']).optional(),
  issuer: z.string().trim().url().max(300).nullish(),
  clientId: z.string().trim().max(200).nullish(),
  clientSecret: z.string().trim().max(400).nullish(),
  samlEntityId: z.string().trim().max(300).nullish(),
  samlSsoUrl: z.string().trim().url().max(500).nullish(),
  samlCert: z.string().trim().max(10000).nullish(),
  enabled: z.boolean().optional(),
  autoProvision: z.boolean().optional(),
  defaultRoleId: uuid.nullish(),
  allowedDomains: z.array(z.string().trim().max(120)).max(20).optional(),
});

export const ssoAdminRoutes = new Hono<AppEnv>()
  .get('/sso-connections', async (c) => c.json({ items: await c.var.db.tx(scope(c, true), (tx) => listSsoConnections(rctx(c, tx))) }))
  .post('/sso-connections', async (c) => {
    const b = body.parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => createSsoConnection(rctx(c, tx), c.env, b)), 201);
  })
  .put('/sso-connections/:id', async (c) => {
    const b = body.partial().parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => updateSsoConnection(rctx(c, tx), c.env, qUuid(c), b)));
  })
  .delete('/sso-connections/:id', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => deleteSsoConnection(rctx(c, tx), qUuid(c)))));
