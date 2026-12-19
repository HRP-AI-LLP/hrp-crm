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

/** Granular per-user AI grant. Admins (owner / users-admin) get everything. Others get exactly what
 *  an admin granted in attributes.aiGrant; the legacy boolean attributes.aiAccess === true means full. */
export interface AiGrant {
  /** 'all' tenant chat models, or a specific list of tenant_ai_providers ids, or [] for none. */
  chat: 'all' | string[];
  tts: boolean;
  stt: boolean;
  image: boolean;
  audio: boolean;
  video: boolean;
}
const FULL_GRANT: AiGrant = { chat: 'all', tts: true, stt: true, image: true, audio: true, video: true };
const NO_GRANT: AiGrant = { chat: [], tts: false, stt: false, image: false, audio: false, video: false };

export function aiGrantOf(principal: Principal): AiGrant {
  if (principal.user.isOwner || hasAdmin(principal.permissions, 'users')) return FULL_GRANT;
  const a = principal.user.attributes as { aiGrant?: Partial<AiGrant>; aiAccess?: boolean } | undefined;
  if (a?.aiGrant) {
    const g = a.aiGrant;
    return {
      chat: g.chat === 'all' ? 'all' : Array.isArray(g.chat) ? g.chat.filter((x): x is string => typeof x === 'string') : [],
      tts: !!g.tts, stt: !!g.stt, image: !!g.image, audio: !!g.audio, video: !!g.video,
    };
  }
  if (a?.aiAccess === true) return FULL_GRANT; // legacy full grant
  return NO_GRANT;
}

/** Has the caller any built-in chat/LLM access (all or some tenant models)? */
export function aiAllowed(principal: Principal): boolean {
  const c = aiGrantOf(principal).chat;
  return c === 'all' || c.length > 0;
}
/** Which built-in chat providers may the caller use: 'all' tenant models or a specific id list. */
export function chatProvidersGrant(principal: Principal): 'all' | string[] {
  return aiGrantOf(principal).chat;
}
/** May the caller use the workspace's server voice models (text-to-speech / speech-to-text)? */
export function canVoice(principal: Principal, kind: 'tts' | 'stt'): boolean {
  const g = aiGrantOf(principal);
  return kind === 'tts' ? g.tts : g.stt;
}

/** May the caller use the knowledge-base chatbot? Admins / chat-granted users, external client-portal
 *  users and chartered accountants (exempt by default), or anyone an admin granted (chatbotAccess). */
export function chatbotAllowed(principal: Principal, isPortal = false): boolean {
  if (isPortal) return true;
  if (aiAllowed(principal)) return true;
  if (principal.user.roles?.includes('chartered_accountant')) return true;
  return (principal.user.attributes as { chatbotAccess?: boolean } | undefined)?.chatbotAccess === true;
}
