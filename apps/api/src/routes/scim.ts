/**
 * SCIM 2.0 endpoints (/scim/v2) for IdP-driven provisioning, plus staff admin (/api/v1/scim-config).
 * SCIM requests authenticate with the workspace's SCIM bearer token (not a staff session); the app
 * mounts tenantResolver before these so the workspace is known from the host.
 */
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import { getScimConfig, rotateScimToken, ScimError, scimAuthorised, scimCreateUser, scimDeleteUser, scimGetUser, scimListUsers, scimPatchUser, scimReplaceUser, setScimConfig } from '../services/scim';

const rctx = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });
const SCIM_CT = 'application/scim+json';
const base = (c: Context<AppEnv>) => `${new URL(c.req.url).origin}/scim/v2`;
const scimErr = (c: Context<AppEnv>, status: number, detail: string, scimType?: string) =>
  c.body(JSON.stringify({ schemas: ['urn:ietf:params:scim:api:messages:2.0:Error'], detail, status: String(status), ...(scimType ? { scimType } : {}) }), status as 400, { 'content-type': SCIM_CT });
const scimJson = (c: Context<AppEnv>, obj: unknown, status = 200) => c.body(JSON.stringify(obj), status as 200, { 'content-type': SCIM_CT });

/** Bearer-token auth for every SCIM request. */
const scimAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await scimAuthorised(c.var.db, c.var.tenant.id, c.req.header('authorization')))) return scimErr(c, 401, 'Unauthorized');
  await next();
};

async function guard(c: Context<AppEnv>, fn: () => Promise<Response>): Promise<Response> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ScimError) return scimErr(c, e.status, e.message, e.scimType);
    return scimErr(c, 500, (e as Error).message);
  }
}

export const scimRoutes = new Hono<AppEnv>()
  .use('/scim/v2/*', scimAuth)
  .get('/scim/v2/ServiceProviderConfig', (c) =>
    scimJson(c, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      filter: { supported: true, maxResults: 200 },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'OAuth Bearer Token' }],
    }),
  )
  .get('/scim/v2/Users', (c) =>
    guard(c, async () => {
      const startIndex = Math.max(1, Number(c.req.query('startIndex') ?? 1) || 1);
      const count = Math.max(1, Number(c.req.query('count') ?? 100) || 100);
      const r = await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => scimListUsers(tx, c.var.tenant.id, base(c), c.req.query('filter') ?? null, startIndex, count));
      return scimJson(c, r);
    }),
  )
  .get('/scim/v2/Users/:id', (c) => guard(c, async () => scimJson(c, await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => scimGetUser(tx, c.var.tenant.id, base(c), c.req.param('id'))))))
  .post('/scim/v2/Users', (c) =>
    guard(c, async () => {
      const body = (await c.req.json()) as Record<string, unknown>;
      const cfg = await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => tx.one<{ default_role_id: string | null }>(`select default_role_id from scim_config where tenant_id = $1`, [c.var.tenant.id]));
      const r = await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => scimCreateUser(tx, c.var.tenant.id, base(c), body, cfg?.default_role_id ?? null));
      return scimJson(c, r, 201);
    }),
  )
  .put('/scim/v2/Users/:id', (c) => guard(c, async () => scimJson(c, await c.var.db.tx({ tenantId: c.var.tenant.id }, async (tx) => scimReplaceUser(tx, c.var.tenant.id, base(c), c.req.param('id'), (await c.req.json()) as Record<string, unknown>)))))
  .patch('/scim/v2/Users/:id', (c) => guard(c, async () => scimJson(c, await c.var.db.tx({ tenantId: c.var.tenant.id }, async (tx) => scimPatchUser(tx, c.var.tenant.id, base(c), c.req.param('id'), (await c.req.json()) as Record<string, unknown>)))))
  .delete('/scim/v2/Users/:id', (c) =>
    guard(c, async () => {
      await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => scimDeleteUser(tx, c.var.tenant.id, c.req.param('id')));
      return c.body(null, 204);
    }),
  )
  // minimal Groups so group-aware IdPs don't error (group→role mapping is a later step)
  .get('/scim/v2/Groups', (c) => scimJson(c, { schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] }));

/* staff admin */
export const scimAdminRoutes = new Hono<AppEnv>()
  .get('/scim-config', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => getScimConfig(rctx(c, tx)))))
  .put('/scim-config', async (c) => {
    const b = z.object({ enabled: z.boolean().optional(), defaultRoleId: z.string().uuid().nullish() }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => setScimConfig(rctx(c, tx), b)));
  })
  .post('/scim-config/token', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => rotateScimToken(rctx(c, tx)))));
