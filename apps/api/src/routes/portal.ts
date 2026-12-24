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
import { forbidden, notFound, unauthorized } from '../lib/errors';
import { scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import { addProjectClient, invitePortalUser, listPortalUsers, listProjectClients, logClientActivity, portalCreateTicket, portalDocuments, portalFromToken, portalFileUrl, portalInvoice, portalInvoices, portalLogin, portalLogout, portalMe, portalMfaDisable, portalMfaEnable, portalMfaSetup, portalOrder, portalOrders, portalProjects, portalRefresh, portalSetPassword, portalTicket, portalTickets, reinviteProjectClient, removeProjectClient, resetPortalUser, setProjectClientRole, setPortalUserStatus } from '../services/portal';
import * as pp from '../services/portal-projects';
import type { PortalPrincipal } from '../services/portal';
import type { Tx } from '../lib/db';
import { actionEmail, appOrigin, mailerConfigured, sendPlatformMail } from '../services/mailer';
import { signedFileUrl } from '../services/files';
import * as ghapp from '../services/github-app';

const uuid = z.string().uuid();
const clientIp = (c: { req: { header(n: string): string | undefined } }) => c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? null;
const portalCookie = (c: Context<AppEnv>) => `portal_rt_${c.var.tenant.slug}`;
const setPortalRefresh = (c: Context<AppEnv>, token: string) => setCookie(c, portalCookie(c), token, { path: '/api/portal', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: REFRESH_TTL_SECONDS });
const requireCsrf = (c: Context<AppEnv>) => { if (c.req.header('x-requested-with') !== 'synapse') throw new ApiError(403, 'csrf', 'Missing X-Requested-With header'); };

/** Email the customer their one-time portal link, if the workspace has email configured. Returns whether it was sent. */
async function sendPortalLink(c: Context<AppEnv>, email: string, token: string, kind: 'invite' | 'reset'): Promise<boolean> {
  if (!mailerConfigured(c.env)) return false;
  // carry the workspace slug so the portal can send X-Tenant (it resolves the workspace by host OR,
  // on the shared app host, by this slug) — otherwise the apex host shows "Unknown workspace"
  const url = `${appOrigin(c.env, c.req.url)}/customer-portal?token=${token}&ws=${c.var.tenant.slug}`;
  const invite = kind === 'invite';
  const mail = actionEmail({
    heading: invite ? `Your ${c.var.tenant.name} portal access` : 'Reset your portal password',
    intro: invite ? `${c.var.tenant.name} has set up a self-service portal where you can view your invoices, orders and raise support requests. Set a password to get started.` : `A password reset was requested for your ${c.var.tenant.name} portal account.`,
    cta: invite ? 'Set your password' : 'Reset password',
    url,
    footer: 'This link expires in 7 days and can be used once.',
  });
  return sendPlatformMail(c.env, { to: email, subject: invite ? `Set up your ${c.var.tenant.name} portal access` : 'Reset your portal password', html: mail.html, text: mail.text }).catch(() => false);
}

/** Best-effort email to the project's staff team when a client raises something in the portal. */
async function notifyStaff(c: Context<AppEnv>, projectId: string, _kind: string, heading: string, body: string, tab: string): Promise<void> {
  if (!mailerConfigured(c.env)) return;
  const emails = await c.var.db
    .tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) =>
      tx
        .query<{ email: string }>(
          `select distinct u.email from project_members m join users u on u.tenant_id = m.tenant_id and u.id = m.user_id
            where m.tenant_id = $1 and m.project_id = $2 and u.email is not null and u.status = 'active'`,
          [c.var.tenant.id, projectId],
        )
        .then((r) => r.map((x) => x.email)),
    )
    .catch(() => [] as string[]);
  if (!emails.length) return;
  const mail = actionEmail({
    heading,
    intro: body,
    cta: 'Open in SanchalanOS',
    url: `${appOrigin(c.env, c.req.url)}/projects/${projectId}?s_project=${tab}`,
    footer: "You're getting this because you're on this project's team.",
  });
  await sendPlatformMail(c.env, { to: emails, subject: heading, html: mail.html, text: mail.text }).catch(() => false);
}
const rctx = (c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx => ({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id });
/** Run a read-only portal query for /portal/projects/:id, validating the id and scoping the tx. */
function portalRead<T>(c: Context<AppEnv>, fn: (tx: Tx, p: PortalPrincipal, id: string) => Promise<T>) {
  const id = c.req.param('id');
  if (!id || !uuid.safeParse(id).success) throw notFound();
  return c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => fn(tx, portalOf(c), id)).then((r) => c.json(r));
}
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
    const b = z.object({ email: z.string().trim().min(3).max(254), password: z.string().min(1).max(200), code: z.string().trim().max(40).optional() }).parse(await c.req.json());
    const r = await portalLogin(c.env, c.var.db, c.var.tenant.id, b.email, b.password, { ua: c.req.header('user-agent') ?? null, ip: clientIp(c) }, b.code ?? null);
    if ('mfaRequired' in r) return c.json({ mfaRequired: true });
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
  .use('/portal/mfa/*', portalAuth)
  .use('/portal/invoices', portalAuth)
  .use('/portal/invoices/*', portalAuth)
  .get('/portal/me', async (c) => c.json(await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalMe(tx, portalOf(c)))))
  .post('/portal/logout', async (c) => {
    const r = await portalLogout(c.var.db, portalOf(c));
    deleteCookie(c, portalCookie(c), { path: '/api/portal' });
    return c.json(r);
  })
  .post('/portal/mfa/setup', async (c) => c.json(await portalMfaSetup(c.env, c.var.db, portalOf(c))))
  .post('/portal/mfa/enable', async (c) => {
    const b = z.object({ code: z.string().trim().min(6).max(40) }).parse(await c.req.json());
    return c.json(await portalMfaEnable(c.env, c.var.db, portalOf(c), b.code));
  })
  .post('/portal/mfa/disable', async (c) => {
    const b = z.object({ code: z.string().trim().min(6).max(40) }).parse(await c.req.json());
    return c.json(await portalMfaDisable(c.env, c.var.db, portalOf(c), b.code));
  })
  .get('/portal/invoices', async (c) => c.json({ items: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalInvoices(tx, portalOf(c))) }))
  .get('/portal/invoices/:id', async (c) => {
    const id = c.req.param('id');
    if (!uuid.safeParse(id).success) throw notFound();
    return c.json(await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalInvoice(tx, portalOf(c), id)));
  })
  .use('/portal/orders', portalAuth)
  .use('/portal/orders/*', portalAuth)
  .use('/portal/tickets', portalAuth)
  .use('/portal/tickets/*', portalAuth)
  .use('/portal/documents', portalAuth)
  .use('/portal/documents/*', portalAuth)
  .use('/portal/projects', portalAuth)
  .use('/portal/projects/*', portalAuth)
  .get('/portal/orders', async (c) => c.json({ items: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalOrders(tx, portalOf(c))) }))
  .get('/portal/orders/:id', async (c) => {
    const id = c.req.param('id');
    if (!uuid.safeParse(id).success) throw notFound();
    return c.json(await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalOrder(tx, portalOf(c), id)));
  })
  .get('/portal/tickets', async (c) => c.json({ items: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalTickets(tx, portalOf(c))) }))
  .post('/portal/tickets', async (c) => {
    const b = z.object({ subject: z.string().trim().min(1).max(200), description: z.string().max(10000).nullish(), priority: z.enum(['low', 'normal', 'high', 'urgent']).nullish() }).parse(await c.req.json());
    return c.json(await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => portalCreateTicket(tx, portalOf(c), b)), 201);
  })
  .get('/portal/tickets/:id', async (c) => {
    const id = c.req.param('id');
    if (!uuid.safeParse(id).success) throw notFound();
    return c.json(await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalTicket(tx, portalOf(c), id)));
  })
  .get('/portal/documents', async (c) => c.json({ items: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalDocuments(tx, portalOf(c))) }))
  .get('/portal/documents/:id/url', async (c) => {
    const id = c.req.param('id');
    if (!uuid.safeParse(id).success) throw notFound();
    return c.json({ url: await portalFileUrl(c.env, c.var.db, portalOf(c), id) });
  })
  /* client project workspace (read) */
  .get('/portal/projects', async (c) => c.json({ items: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => portalProjects(tx, portalOf(c))) }))
  .get('/portal/projects/:id', (c) => portalRead(c, (tx, p, id) => pp.portalProjectOne(tx, p, id)))
  .get('/portal/projects/:id/tasks', (c) => portalRead(c, (tx, p, id) => pp.portalTasks(tx, p, id)))
  .get('/portal/projects/:id/boards', (c) => portalRead(c, (tx, p, id) => pp.portalBoards(tx, p, id)))
  .get('/portal/projects/:id/sprints', (c) => portalRead(c, (tx, p, id) => pp.portalSprints(tx, p, id)))
  .get('/portal/projects/:id/epics', (c) => portalRead(c, (tx, p, id) => pp.portalEpics(tx, p, id)))
  .get('/portal/projects/:id/queries', (c) => portalRead(c, (tx, p, id) => pp.portalQueries(tx, p, id)))
  .get('/portal/projects/:id/releases', (c) => portalRead(c, (tx, p, id) => pp.portalReleases(tx, p, id)))
  .get('/portal/projects/:id/gantt', (c) => portalRead(c, (tx, p, id) => pp.portalGantt(tx, p, id)))
  .get('/portal/projects/:id/milestones', (c) => portalRead(c, (tx, p, id) => pp.portalMilestones(tx, p, id)))
  .get('/portal/projects/:id/time', (c) => portalRead(c, (tx, p, id) => pp.portalTime(tx, p, id)))
  .get('/portal/projects/:id/team', (c) => portalRead(c, (tx, p, id) => pp.portalTeam(tx, p, id)))
  .get('/portal/projects/:id/dashboard', (c) => portalRead(c, (tx, p, id) => pp.portalDashboard(tx, p, id)))
  /* ── client sign-off: items awaiting the client's approval ── */
  .get('/portal/projects/:id/signoff', (c) => portalRead(c, (tx, p, id) => pp.portalSignoffList(tx, p, id)))
  .get('/portal/signoff/count', async (c) => c.json({ count: await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => pp.portalSignoffCount(tx, portalOf(c))) }))
  .patch('/portal/projects/:id/signoff/:tid', async (c) => {
    requireCsrf(c);
    const pid = c.req.param('id');
    const tid = c.req.param('tid');
    if (!uuid.safeParse(pid).success || !uuid.safeParse(tid).success) throw notFound();
    const b = z.object({ name: z.string().trim().min(1).max(300).optional(), description: z.string().max(20000).nullish(), dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish() }).parse(await c.req.json());
    return c.json(await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => pp.portalSignoffEdit(tx, portalOf(c), pid, tid, b)));
  })
  .post('/portal/projects/:id/signoff/:tid/decision', async (c) => {
    requireCsrf(c);
    const pid = c.req.param('id');
    const tid = c.req.param('tid');
    if (!uuid.safeParse(pid).success || !uuid.safeParse(tid).success) throw notFound();
    const b = z.object({ decision: z.enum(['approve', 'changes']), note: z.string().max(2000).nullish() }).parse(await c.req.json());
    const r = await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => pp.portalSignoffDecide(tx, portalOf(c), pid, tid, b));
    const verb = r.notify.decision === 'approve' ? 'approved' : 'requested changes on';
    void notifyStaff(c, pid, 'signoff', `Client ${verb} ${r.notify.itemKey}`, `${r.notify.actor} ${verb} “${r.notify.name}”${r.notify.note ? `: ${r.notify.note}` : ''}`, 'tasks');
    return c.json({ ok: true, status: r.status });
  })
  /* client documents the staff shared with this client */
  .get('/portal/projects/:id/documents', (c) => portalRead(c, (tx, p, id) => pp.portalClientDocuments(tx, p, id)))
  .get('/portal/projects/:id/documents/:docId/url', async (c) => {
    const pid = c.req.param('id');
    const docId = c.req.param('docId');
    if (!uuid.safeParse(pid).success || !uuid.safeParse(docId).success) throw notFound();
    const f = await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => pp.portalDocFile(tx, portalOf(c), pid, docId));
    void c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => logClientActivity(tx, c.var.tenant.id, portalOf(c).portalUserId, 'download', 'project_document', docId)).catch(() => {});
    return c.json({ url: f.driveLink ?? (await signedFileUrl(c.env, c.var.tenant.id, f.fileId, false)) });
  })
  /* release artifact download */
  .get('/portal/projects/:id/releases/files/:fileId/url', async (c) => {
    const pid = c.req.param('id');
    const fileId = c.req.param('fileId');
    if (!uuid.safeParse(pid).success || !uuid.safeParse(fileId).success) throw notFound();
    const fid = await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, (tx) => pp.portalReleaseFile(tx, portalOf(c), pid, fileId));
    void c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => logClientActivity(tx, c.var.tenant.id, portalOf(c).portalUserId, 'download', 'release_artifact', fid)).catch(() => {});
    return c.json({ url: await signedFileUrl(c.env, c.var.tenant.id, fid, false) });
  })
  /* source code as a zip deliverable — only when the project allows client code download */
  .get('/portal/projects/:id/code.zip', async (c) => {
    const pid = c.req.param('id');
    if (!uuid.safeParse(pid).success) throw notFound();
    const ref = c.req.query('ref') || undefined;
    const out = await c.var.db.tx({ tenantId: c.var.tenant.id, readOnly: true }, async (tx) => {
      await pp.portalProjectOne(tx, portalOf(c), pid); // asserts this client is on the project (throws otherwise)
      const pr = await tx.one<{ on: boolean | null }>(`select (custom->>'clientCode')::boolean as on from projects where tenant_id = $1 and id = $2`, [c.var.tenant.id, pid]);
      if (!pr?.on) throw forbidden('Code download is not enabled for this project. Ask your delivery team.');
      return ghapp.fetchRepoZip(c.env, tx, c.var.tenant.id, pid, { ref });
    });
    void c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => logClientActivity(tx, c.var.tenant.id, portalOf(c).portalUserId, 'download', 'code_zip', pid)).catch(() => {});
    return new Response(out.stream, { headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${out.filename}"` } });
  })
  /* client posts a query / feedback / support request; staff get a nudge */
  .post('/portal/projects/:id/queries', async (c) => {
    requireCsrf(c);
    const pid = c.req.param('id');
    if (!uuid.safeParse(pid).success) throw notFound();
    const b = z.object({ kind: z.enum(['query', 'feedback', 'support']).optional(), subject: z.string().trim().min(1).max(200), body: z.string().max(8000).optional(), rating: z.number().int().min(1).max(5).optional() }).parse(await c.req.json());
    const r = await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => pp.portalCreateQuery(tx, portalOf(c), pid, b));
    void notifyStaff(c, pid, 'query', `New client ${b.kind ?? 'query'}: ${b.subject}`, b.subject, 'clientqa');
    return c.json({ id: r.id }, 201);
  })
  /* client raises a bug or feature request — auto-bucketed into the active sprint, then staff emailed */
  .post('/portal/projects/:id/work', async (c) => {
    requireCsrf(c);
    const pid = c.req.param('id');
    if (!uuid.safeParse(pid).success) throw notFound();
    const b = z.object({ kind: z.enum(['bug', 'feature']).optional(), name: z.string().trim().min(1).max(300), description: z.string().max(19000).optional(), priority: z.enum(['low', 'medium', 'high', 'urgent']).optional() }).parse(await c.req.json());
    const r = await c.var.db.tx({ tenantId: c.var.tenant.id }, (tx) => pp.portalCreateWorkItem(tx, portalOf(c), pid, b));
    const label = r.notify.workType === 'bug' ? 'bug' : 'feature request';
    if (r.notify.emails.length && mailerConfigured(c.env)) {
      const mail = actionEmail({
        heading: `New client ${label}: ${r.notify.itemKey}`,
        intro: `${r.notify.raisedBy} raised a ${label} on ${r.notify.projectName}: “${r.notify.name}”. It's in the active sprint under “Client requests”.`,
        cta: 'Open in SanchalanOS',
        url: `${appOrigin(c.env, c.req.url)}/projects/${pid}?s_project=tasks`,
        footer: "You're getting this because you're on this project's team.",
      });
      void sendPlatformMail(c.env, { to: r.notify.emails, subject: `New client ${label} on ${r.notify.projectName}: ${r.notify.itemKey}`, html: mail.html, text: mail.text }).catch(() => false);
    }
    return c.json({ id: r.id }, 201);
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
    const r = await c.var.db.tx(scope(c), (tx) => invitePortalUser(rctx(c, tx), qUuid(c), b));
    const emailed = await sendPortalLink(c, b.email, r.inviteToken, 'invite');
    return c.json({ ...r, emailed }, 201);
  })
  .post('/portal-users/:id/reset', async (c) => {
    const r = await c.var.db.tx(scope(c), (tx) => resetPortalUser(rctx(c, tx), qUuid(c)));
    const email = await c.var.db.tx(scope(c, true), (tx) => tx.one<{ email: string }>(`select email from portal_users where tenant_id = $1 and id = $2`, [c.var.tenant.id, r.id]));
    const emailed = email ? await sendPortalLink(c, email.email, r.resetToken, 'reset') : false;
    return c.json({ ...r, emailed });
  })
  .put('/portal-users/:id/status', async (c) => {
    const b = z.object({ status: z.enum(['active', 'disabled']) }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => setPortalUserStatus(rctx(c, tx), qUuid(c), b.status)));
  })
  /* client access to a project (managed by the project's team; client projects only) */
  .get('/projects/:id/clients', async (c) => c.json({ items: await c.var.db.tx(scope(c, true), (tx) => listProjectClients(rctx(c, tx), qUuid(c))) }))
  .post('/projects/:id/clients', async (c) => {
    const b = z.object({ email: z.string().trim().min(3).max(254), fullName: z.string().trim().max(160).nullish(), role: z.enum(['client_admin', 'client_collaborator', 'client_viewer']).optional() }).parse(await c.req.json());
    const r = await c.var.db.tx(scope(c), (tx) => addProjectClient(rctx(c, tx), qUuid(c), b));
    const emailed = r.inviteToken ? await sendPortalLink(c, r.email, r.inviteToken, 'invite') : false;
    return c.json({ ...r, emailed }, 201);
  })
  .put('/projects/:id/clients/:uid/role', async (c) => {
    const b = z.object({ role: z.enum(['client_admin', 'client_collaborator', 'client_viewer']) }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => setProjectClientRole(rctx(c, tx), qUuid(c), qUuid(c, 'uid'), b.role)));
  })
  .delete('/projects/:id/clients/:uid', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => removeProjectClient(rctx(c, tx), qUuid(c), qUuid(c, 'uid')))))
  .post('/projects/:id/clients/:uid/reinvite', async (c) => {
    const r = await c.var.db.tx(scope(c), (tx) => reinviteProjectClient(rctx(c, tx), qUuid(c), qUuid(c, 'uid')));
    const email = await c.var.db.tx(scope(c, true), (tx) => tx.one<{ email: string }>(`select email from portal_users where tenant_id = $1 and id = $2`, [c.var.tenant.id, r.portalUserId]));
    const emailed = email ? await sendPortalLink(c, email.email, r.token, r.kind as 'invite' | 'reset') : false;
    return c.json({ ...r, emailed });
  });
