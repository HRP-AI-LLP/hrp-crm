/**
 * Customer self-service portal routes.
 *
 *   /api/portal/*            — the customer-facing API (separate token audience, scoped to one account)
 *   portalAdminRoutes        — staff endpoints (/api/v1) to invite / disable portal users for an account
 *
 * The app mounts tenantResolver before these so c.var.tenant is the workspace resolved by host; the
 * authed portal routes then run portalAuth, which sets c.var.portal from the portal token.
 */
import { Hono } from 'hono';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import { REFRESH_TTL_SECONDS } from '../lib/jwt';
import { ApiError } from '../lib/errors';
import type { AppEnv } from '../env';
import { notFound, unauthorized } from '../lib/errors';
import { scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import { invitePortalUser, listPortalUsers, portalFromToken, portalInvoice, portalInvoices, portalLogin, portalLogout, portalMe, portalRefresh, portalSetPassword, resetPortalUser, setPortalUserStatus } from '../services/portal';

const uuid = z.string().uuid();
const clientIp = (c: { req: { header(n: string): string | undefined } }) => c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
const portalCookie = (c: Context<AppEnv>) => `portal_rt_${c.var.tenant.slug}`;
const setPortalRefresh = (c: Context<AppEnv>, token: string) => setCookie(c, portalCookie(c), token, { path: '/api/portal', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: REFRESH_TTL_SECONDS });
const requireCsrf = (c: Context<AppEnv>) => { if (c.req.header('x-requested-with') !== 'synapse') throw new ApiError(403, 'csrf', 'Missing X-Requested-With header'); };
const rctx = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });
const portalOf = (c: { var: AppEnv['Variables'] }) => {
  const p = c.var.portal;
  if (!p) throw unauthorized('Sign in to the portal');
  return p;
};

/** Verifies the portal bearer token and that its session is live; sets c.var.portal. */
const portalAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const auth = c.req.header('authorization');
  const token = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
  if (!token) throw unauthorized('Sign in to the portal');
  c.set('portal', await portalFromToken(c.env, c.var.db, c.var.tenant.id, token));
  await next();
};

/* public: login + set-password (no portal session yet) */
export const portalPublicRoutes = new Hono<AppEnv>()
  .post('/portal/login', async (c) => {
    const b = z.object({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(200) }).parse(await c.req.json());
    const r = await portalLogin(c.env, c.var.db, c.var.tenant.id, b.email, b.password, { ua: c.req.header('user-agent') ?? null, ip: clientIp(c) });
    setPortalRefresh(c, r.refresh);
    return c.json({ accessToken: r.accessToken, user: r.user });
  })
  .post('/portal/refresh', async (c) => {
    requireCsrf(c);
    const rt = getCookie(c, portalCookie(c));
    if (!rt) throw unauthorized('No portal session');
    const r = await portalRefresh(c.env, c.var.db, c.var.tenant.id, rt);
    setPortalRefresh(c, r.refresh);
    return c.json({ accessToken: r.accessToken });
  })
  .post('/portal/set-password', async (c) => {
    const b = z.object({ token: z.string().min(10).max(200), password: z.string().min(1).max(200) }).parse(await c.req.json());
    return c.json(await portalSetPassword(c.var.db, c.var.tenant.id, b.token, b.password));
  });

/* authed customer API */
export const portalAuthedRoutes = new Hono<AppEnv>()
  .use('/portal/me', portalAuth)
  .use('/portal/logout', portalAuth)
  .use('/portal/invoices', portalAuth)
  .use('/portal/invoices/*', portalAuth)
  .get('/portal/me', async (c) => c.json(await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalMe(tx, portalOf(c)))))
  .post('/portal/logout', async (c) => {
    const r = await portalLogout(c.var.db, portalOf(c));
    deleteCookie(c, portalCookie(c), { path: '/api/portal' });
    return c.json(r);
  })
  .get('/portal/invoices', async (c) => c.json({ items: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalInvoices(tx, portalOf(c))) }))
  .get('/portal/invoices/:id', async (c) => {
    const id = c.req.param('id');
    if (!uuid.safeParse(id).success) throw notFound();
    return c.json(await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalInvoice(tx, portalOf(c), id)));
  });

const qUuid = (c: { req: { param: (k: string) => string } }, k = 'id') => {
  const v = c.req.param(k);
  if (!uuid.safeParse(v).success) throw notFound();
  return v;
};

/* staff: manage a customer account's portal users (mounted under /api/v1, so authenticate() applies) */
export const portalAdminRoutes = new Hono<AppEnv>()
  .get('/accounts/:id/portal-users', async (c) => c.json({ items: await c.var.db.tx(scope(c, true), (tx) => listPortalUsers(rctx(c, tx), qUuid(c))) }))
  .post('/accounts/:id/portal-users', async (c) => {
    const b = z.object({ email: z.string().trim().min(3).max(254), fullName: z.string().trim().max(160).nullish() }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => invitePortalUser(rctx(c, tx), qUuid(c), b)), 201);
  })
  .post('/portal-users/:id/reset', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => resetPortalUser(rctx(c, tx), qUuid(c)))))
  .put('/portal-users/:id/status', async (c) => {
    const b = z.object({ status: z.enum(['active', 'disabled']) }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => setPortalUserStatus(rctx(c, tx), qUuid(c), b.status)));
  });
