/**
 * "View as" control endpoints, mounted under /api/admin (so they bypass areaGuard and always run as the
 * real admin, even while an impersonation is active — see the overlay in middleware.authenticate).
 * Only an owner or a user-admin may start one, and nobody but the owner may view as the owner or another
 * user-admin (no privilege escalation). Every start/stop is recorded in the impersonations table.
 */
import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { hasAdmin } from '@synapse/shared';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { REFRESH_TTL_SECONDS } from '../lib/jwt';
import { scope } from '../middleware';
import { endActiveImpersonation, IMPERSONATION_TTL_MIN } from '../services/impersonation';
import { adminMintPortalSession } from '../services/portal';
import { loadPrincipal } from '../services/tenancy';

const uuid = z.string().uuid();
const canViewAs = (c: { var: AppEnv['Variables'] }) => c.var.principal.user.isOwner || hasAdmin(c.var.principal.permissions, 'users');

export const viewAsRoutes = new Hono<AppEnv>()
  .get('/view-as/targets', async (c) => {
    if (!canViewAs(c)) throw forbidden('Only an owner or user admin can use View as');
    return c.json(
      await c.var.db.tx(scope(c, true), async (tx) => {
        const users = await tx.query(
          `select u.id, u.full_name, u.email, u.is_owner, coalesce(array_agg(r.key) filter (where r.key is not null), '{}') as roles
             from users u left join user_roles ur on ur.tenant_id = u.tenant_id and ur.user_id = u.id
             left join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id
            where u.tenant_id = $1 and not u.is_agent and u.status = 'active' and u.id <> $2
            group by u.id order by u.full_name nulls last, u.email`,
          [c.var.tenant.id, c.var.principal.user.id],
        );
        return { users };
      }),
    );
  })
  // external customer-portal clients, for the "Client users" section of Settings → Users
  .get('/view-as/clients', async (c) => {
    if (!canViewAs(c)) throw forbidden('Only an owner or user admin can use View as');
    return c.json(
      await c.var.db.tx(scope(c, true), async (tx) => {
        const clients = await tx.query(
          `select pu.id, pu.full_name, pu.email, pu.status, pu.last_login_at, a.id as account_id, a.name as account,
                  coalesce(jsonb_agg(distinct jsonb_build_object('project', p.name, 'role', m.role)) filter (where p.id is not null), '[]'::jsonb) as projects
             from portal_users pu
             join accounts a on a.tenant_id = pu.tenant_id and a.id = pu.account_id
             left join portal_project_members m on m.tenant_id = pu.tenant_id and m.portal_user_id = pu.id
             left join projects p on p.tenant_id = m.tenant_id and p.id = m.project_id and p.deleted_at is null
            where pu.tenant_id = $1
            group by pu.id, a.id, a.name order by a.name, pu.full_name nulls last, pu.email`,
          [c.var.tenant.id],
        );
        return { clients };
      }),
    );
  })
  .post('/view-as/start', async (c) => {
    if (!canViewAs(c)) throw forbidden('Only an owner or user admin can use View as');
    const b = z.object({ targetUserId: uuid, reason: z.string().trim().max(300).optional() }).parse(await c.req.json());
    const admin = c.var.principal;
    if (b.targetUserId === admin.user.id) throw badRequest("That's already you");
    const r = await c.var.db.tx(scope(c), async (tx) => {
      const t = await tx.one<{ id: string; status: string; is_owner: boolean }>(`select id, status, is_owner from users where tenant_id = $1 and id = $2 and not is_agent`, [c.var.tenant.id, b.targetUserId]);
      if (!t) throw notFound('User not found');
      if (t.status === 'disabled') throw badRequest('That user is disabled');
      // no privilege escalation: only the owner may view as the owner or another user-admin
      if (!admin.user.isOwner) {
        const target = await loadPrincipal(c.env, tx, c.var.tenant, c.var.meta, b.targetUserId, admin.sessionId);
        if (target && (target.user.isOwner || hasAdmin(target.permissions, 'users'))) throw forbidden('Only the owner can view as an owner or another user admin');
      }
      await tx.query(
        `update impersonations set ended_at = now() where tenant_id = $1 and ended_at is null and admin_session_family = (select family_id from sessions where tenant_id = $1 and id = $2::uuid)`,
        [c.var.tenant.id, admin.sessionId],
      );
      const row = await tx.one<{ id: string; expires_at: string }>(
        `insert into impersonations (tenant_id, admin_user_id, admin_session_family, target_kind, target_user_id, reason, expires_at)
         values ($1, $2, (select family_id from sessions where tenant_id = $1 and id = $3::uuid), 'user', $4, $5, now() + make_interval(mins => $6))
         returning id, expires_at`,
        [c.var.tenant.id, admin.user.id, admin.sessionId, b.targetUserId, b.reason ?? null, IMPERSONATION_TTL_MIN],
      );
      return { id: row!.id, expiresAt: row!.expires_at };
    });
    return c.json(r, 201);
  })
  .post('/view-as/stop', async (c) => {
    await c.var.db.tx(scope(c), (tx) => endActiveImpersonation(tx, c.var.tenant.id, c.var.principal.sessionId));
    return c.json({ ok: true });
  })
  // view as an external customer-portal client: record the audit, mint a portal session, set the portal
  // cookie, and tell the UI to open /customer-portal (which bootstraps as the client from that cookie).
  .post('/view-as/portal', async (c) => {
    if (!canViewAs(c)) throw forbidden('Only an owner or user admin can use View as');
    const b = z.object({ portalUserId: uuid, reason: z.string().trim().max(300).optional() }).parse(await c.req.json());
    const admin = c.var.principal;
    await c.var.db.tx(scope(c), async (tx) => {
      await tx.query(
        `update impersonations set ended_at = now() where tenant_id = $1 and ended_at is null and admin_session_family = (select family_id from sessions where tenant_id = $1 and id = $2::uuid)`,
        [c.var.tenant.id, admin.sessionId],
      );
      await tx.query(
        `insert into impersonations (tenant_id, admin_user_id, admin_session_family, target_kind, target_portal_user_id, reason, expires_at)
         values ($1, $2, (select family_id from sessions where tenant_id = $1 and id = $3::uuid), 'portal', $4, $5, now() + make_interval(mins => $6))`,
        [c.var.tenant.id, admin.user.id, admin.sessionId, b.portalUserId, b.reason ?? null, IMPERSONATION_TTL_MIN],
      );
    });
    const s = await adminMintPortalSession(c.var.db, c.var.tenant.id, b.portalUserId, { ua: c.req.header('user-agent') ?? null, ip: null });
    setCookie(c, `portal_rt_${c.var.tenant.slug}`, s.refresh, { path: '/api/portal', secure: true, httpOnly: true, sameSite: 'Strict', maxAge: REFRESH_TTL_SECONDS });
    // a readable marker so the portal shows an "exit view-as" banner (not sensitive — just the client's name)
    setCookie(c, `portal_viewas_${c.var.tenant.slug}`, encodeURIComponent(s.name), { path: '/', secure: true, httpOnly: false, sameSite: 'Strict', maxAge: REFRESH_TTL_SECONDS });
    return c.json({ ok: true, url: `/customer-portal?ws=${c.var.tenant.slug}` });
  });
