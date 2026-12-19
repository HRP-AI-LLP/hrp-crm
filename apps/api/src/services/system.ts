import { hasAdmin, mergePermissions } from '@synapse/shared';
import type { Principal } from '../env';
import type { Env, TenantInfo } from '../env';
import type { Tx } from '../lib/db';
import type { RecordCtx } from './records';
import { loadMeta, loadPrincipal } from './tenancy';
/** The principal background work runs as: full access inside one workspace (RLS still applies). */
export function systemPrincipal(userId: string | null, objectKeys: string[]): Principal {
  return {
    user: { id: userId ?? '00000000-0000-0000-0000-000000000000', email: 'system@synapse', fullName: 'Automation', isOwner: false, status: 'active', attributes: {}, roles: ['system'] },
    permissions: mergePermissions([{ objects: { '*': { read: 'all', create: true, update: 'all', delete: 'all' } }, admin: ['*'] }], objectKeys),
    sessionId: 'system',
  };
}


/** Acting as a real person outside a request (mailbox sync, OAuth callbacks): their own permissions. */
export async function actAs(env: Env, tx: Tx, tenantId: string, userId: string, sessionId: string): Promise<RecordCtx | null> {
  const t = await tx.one<{ id: string; slug: string; name: string; status: string; meta_version: number }>(`select id, slug, name, status, meta_version from tenants where id = $1`, [tenantId]);
  if (!t) return null;
  const tenant: TenantInfo = { id: t.id, slug: t.slug, name: t.name, status: t.status, metaVersion: t.meta_version };
  const meta = await loadMeta(env, tx, tenant);
  const principal = await loadPrincipal(env, tx, tenant, meta, userId, sessionId);
  if (!principal || principal.user.status !== 'active') return null;
  return { tx, meta, principal, tenantId };
}

/** Background work inside one workspace with full access (scheduled jobs). Acts as the workspace owner. */
export async function systemCtxFor(env: Env, tx: Tx, tenantId: string): Promise<RecordCtx | null> {
  const t = await tx.one<{ id: string; slug: string; name: string; status: string; meta_version: number }>(`select id, slug, name, status, meta_version from tenants where id = $1`, [tenantId]);
  if (!t) return null;
  const meta = await loadMeta(env, tx, { id: t.id, slug: t.slug, name: t.name, status: t.status, metaVersion: t.meta_version });
  const owner = await tx.one<{ id: string }>(`select id from users where tenant_id = $1 and is_owner limit 1`, [tenantId]);
  return { tx, meta, tenantId, principal: systemPrincipal(owner?.id ?? null, meta.objects.map((o) => o.key)) };
}

/** Has the caller been granted built-in (workspace / platform) AI? Admins always; others by grant. */
export function aiAllowed(principal: Principal): boolean {
  return !!principal.user.isOwner || hasAdmin(principal.permissions, 'users') || (principal.user.attributes as { aiAccess?: boolean } | undefined)?.aiAccess === true;
}

/** May the caller use the knowledge-base chatbot? Admins and AI-granted users, external client-portal
 *  users and chartered accountants (exempt by default), or anyone an admin granted (attributes.chatbotAccess). */
export function chatbotAllowed(principal: Principal, isPortal = false): boolean {
  if (isPortal) return true; // external client-portal users
  if (aiAllowed(principal)) return true;
  if (principal.user.roles?.includes('chartered_accountant')) return true;
  return (principal.user.attributes as { chatbotAccess?: boolean } | undefined)?.chatbotAccess === true;
}
