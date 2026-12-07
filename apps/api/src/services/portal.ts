/**
 * Customer self-service portal — backend.
 *
 * A portal user is an EXTERNAL login attached to exactly one customer account. It is not a staff
 * user: it signs in on a separate token audience (lib/jwt signPortalToken) and every data query here
 * filters by the portal user's own account_id, so one customer can never see another's data, and a
 * portal token can never be used against the staff API.
 *
 * Two sides:
 *   - staff (admin): create / invite / disable portal users for an account — called inside a normal
 *     staff request transaction, so RLS + the books/billing permission already apply.
 *   - portal (customer): login, set-password, me, and the read-only data (invoices to start).
 */
import { hashPassword, passwordPolicyError, verifyPassword } from '@synapse/shared';
import { badRequest, forbidden, notFound, unauthorized } from '../lib/errors';
import { decryptSecret, encryptSecret, randomToken, sha256Hex } from '../lib/crypto';
import { newTotpSecret, otpauthUri, recoveryCodes, verifyTotp } from '../lib/totp';
import { REFRESH_TTL_SECONDS, signPortalToken, verifyPortalToken } from '../lib/jwt';
import type { Env } from '../env';
import type { Db, Tx } from '../lib/db';
import { hasAdmin } from '@synapse/shared';
import { nextDocumentNumber } from './numbering';
import { signedFileUrl } from './files';

/**
 * Record a customer-portal client's action in the admin activity log. actor_id is left null (a portal
 * user is not a `users` row); the client is named through portal_user_id. Best-effort — never blocks
 * the action it logs.
 */
export async function logClientActivity(
  tx: Tx,
  tenantId: string,
  portalUserId: string,
  action: string,
  objectKey: string,
  recordId: string | null = null,
  changes: Record<string, unknown> | null = null,
): Promise<void> {
  try {
    await tx.query(
      `insert into audit_logs (tenant_id, actor_id, action, object_key, record_id, portal_user_id, changes) values ($1, null, $2, $3, $4, $5, $6)`,
      [tenantId, action, objectKey, recordId, portalUserId, changes ? JSON.stringify(changes) : null],
    );
  } catch {
    /* logging must never break the client's action */
  }
}
import { projectAccess } from './projects';
import type { RecordCtx } from './records';

const MAX_FAILED = 5;
const LOCK_MINUTES = 15;
const INVITE_TTL_SECONDS = 7 * 24 * 3600;

export interface PortalPrincipal {
  portalUserId: string;
  accountId: string;
  sessionId: string;
  tenantId: string;
}

/* ─────────────────────────── client project access ─────────────────────────── */

/** Client roles map onto the same access levels the internal project services already enforce. */
export type PortalRole = 'client_admin' | 'client_collaborator' | 'client_viewer';
export type PortalLevel = 'manage' | 'member' | 'view';
const PORTAL_RANK: Record<PortalLevel, number> = { view: 1, member: 2, manage: 3 };
export function portalRoleLevel(role: string): PortalLevel {
  return role === 'client_admin' ? 'manage' : role === 'client_collaborator' ? 'member' : 'view';
}

/** The client projects this portal user may see, with their role. Scoped hard to their own account. */
export async function portalProjects(tx: Tx, p: PortalPrincipal) {
  return tx.query<{ id: string; name: string; project_code: string | null; status: string; start_date: string | null; end_date: string | null; role: PortalRole }>(
    `select pr.id, pr.name, pr.project_code, pr.status, pr.start_date, pr.end_date, m.role
       from portal_project_members m
       join projects pr on pr.tenant_id = m.tenant_id and pr.id = m.project_id
      where m.tenant_id = $1 and m.portal_user_id = $2 and pr.account_id = $3
        and pr.deleted_at is null and pr.project_kind = 'client'
      order by pr.name`,
    [p.tenantId, p.portalUserId, p.accountId],
  );
}

/**
 * Assert the portal user has at least `need` on a project, and that the project is a client project
 * belonging to their own account. Returns the role + level. Throws notFound (never leaks existence)
 * when there is no membership, forbidden when the level is too low.
 */
export async function portalProjectAccess(tx: Tx, p: PortalPrincipal, projectId: string, need: PortalLevel = 'view'): Promise<{ role: PortalRole; level: PortalLevel }> {
  const m = await tx.one<{ role: PortalRole }>(
    `select m.role
       from portal_project_members m
       join projects pr on pr.tenant_id = m.tenant_id and pr.id = m.project_id
      where m.tenant_id = $1 and m.portal_user_id = $2 and m.project_id = $3 and pr.account_id = $4
        and pr.deleted_at is null and pr.project_kind = 'client'`,
    [p.tenantId, p.portalUserId, projectId, p.accountId],
  );
  if (!m) throw notFound('Project not found');
  const level = portalRoleLevel(m.role);
  if (PORTAL_RANK[level] < PORTAL_RANK[need]) throw forbidden(need === 'manage' ? 'Only a client admin can do that' : 'You do not have permission to change this');
  return { role: m.role, level };
}

/* ─────────────────────────── staff (admin) side ─────────────────────────── */

function assertPortalAdmin(ctx: RecordCtx) {
  const p = ctx.principal.permissions;
  if (!hasAdmin(p, 'billing') && !hasAdmin(p, 'books') && !hasAdmin(p, 'crm')) throw forbidden('Managing portal access needs the billing, books or CRM permission');
}

export async function listPortalUsers(ctx: RecordCtx, accountId: string) {
  assertPortalAdmin(ctx);
  return ctx.tx.query<{ id: string; email: string; full_name: string | null; status: string; last_login_at: string | null; created_at: string }>(
    `select id, email, full_name, status, last_login_at, created_at from portal_users where tenant_id = $1 and account_id = $2 order by created_at desc`,
    [ctx.tenantId, accountId],
  );
}

/** Creates a portal user in 'invited' state and returns a one-time token the customer uses to set a password. */
export async function invitePortalUser(ctx: RecordCtx, accountId: string, input: { email: string; fullName?: string | null }) {
  assertPortalAdmin(ctx);
  const acc = await ctx.tx.one(`select 1 from accounts where tenant_id = $1 and id = $2 and deleted_at is null`, [ctx.tenantId, accountId]);
  if (!acc) throw notFound('Customer account not found');
  const email = input.email.trim().toLowerCase();
  if (email.length < 3 || !email.includes('@')) throw badRequest('A valid email is required');
  const dup = await ctx.tx.one(`select 1 from portal_users where tenant_id = $1 and lower(email) = $2`, [ctx.tenantId, email]);
  if (dup) throw badRequest('A portal user with this email already exists');
  const u = await ctx.tx.one<{ id: string }>(
    `insert into portal_users (tenant_id, account_id, email, full_name, status) values ($1, $2, $3, $4, 'invited') returning id`,
    [ctx.tenantId, accountId, email, input.fullName?.trim() || null],
  );
  const token = await issueToken(ctx.tx, ctx.tenantId, u!.id, 'invite');
  return { id: u!.id, email, inviteToken: token };
}

export async function setPortalUserStatus(ctx: RecordCtx, id: string, status: 'active' | 'disabled') {
  assertPortalAdmin(ctx);
  const r = await ctx.tx.one<{ id: string }>(`update portal_users set status = $3 where tenant_id = $1 and id = $2 and status <> 'invited' returning id`, [ctx.tenantId, id, status]);
  if (!r) throw notFound('Portal user not found (or still invited)');
  // disabling drops every live session at once
  if (status === 'disabled') await ctx.tx.query(`update portal_sessions set revoked_at = now() where tenant_id = $1 and portal_user_id = $2 and revoked_at is null`, [ctx.tenantId, id]);
  return { id, status };
}

/** New one-time reset token for a portal user (staff-initiated password reset). */
export async function resetPortalUser(ctx: RecordCtx, id: string) {
  assertPortalAdmin(ctx);
  const u = await ctx.tx.one<{ id: string }>(`select id from portal_users where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!u) throw notFound('Portal user not found');
  return { id, resetToken: await issueToken(ctx.tx, ctx.tenantId, id, 'reset') };
}

async function issueToken(tx: Tx, tenantId: string, portalUserId: string, kind: 'invite' | 'reset') {
  const token = randomToken(32);
  await tx.query(
    `insert into portal_tokens (tenant_id, portal_user_id, token_hash, kind, expires_at) values ($1, $2, $3, $4, now() + make_interval(secs => $5))`,
    [tenantId, portalUserId, await sha256Hex(token), kind, INVITE_TTL_SECONDS],
  );
  return token;
}

/* ─── staff: client access to a project (client projects only; gated by project 'manage') ─── */

const CLIENT_ROLES: readonly PortalRole[] = ['client_admin', 'client_collaborator', 'client_viewer'];

/** The client (portal) users with access to a project, with role and portal status. */
export async function listProjectClients(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'member');
  return ctx.tx.query<{ portal_user_id: string; email: string; full_name: string | null; status: string; role: PortalRole; last_login_at: string | null; created_at: string }>(
    `select m.portal_user_id, u.email, u.full_name, u.status, m.role, u.last_login_at, m.created_at
       from portal_project_members m join portal_users u on u.tenant_id = m.tenant_id and u.id = m.portal_user_id
      where m.tenant_id = $1 and m.project_id = $2 order by u.full_name nulls last, u.email`,
    [ctx.tenantId, projectId],
  );
}

/**
 * Grant a client access to a project. The project must be a client project linked to a customer
 * account; the portal user is that account's external login — created & invited if new, reused if it
 * already exists for the same account. Returns an invite token when a fresh invite was issued.
 */
export async function addProjectClient(ctx: RecordCtx, projectId: string, input: { email: string; fullName?: string | null; role?: PortalRole }) {
  const { project } = await projectAccess(ctx, projectId, 'manage');
  if (project.project_kind !== 'client') throw badRequest('Client access is only for client projects, not in-house projects');
  if (!project.account_id) throw badRequest('Link this project to a customer account first, then add client users');
  const role: PortalRole = CLIENT_ROLES.includes(input.role as PortalRole) ? (input.role as PortalRole) : 'client_viewer';
  const email = input.email.trim().toLowerCase();
  if (email.length < 3 || !email.includes('@')) throw badRequest('A valid email is required');

  const existing = await ctx.tx.one<{ id: string; account_id: string; status: string }>(`select id, account_id, status from portal_users where tenant_id = $1 and lower(email) = $2`, [ctx.tenantId, email]);
  let portalUserId: string;
  let inviteToken: string | null = null;
  if (existing) {
    if (existing.account_id !== project.account_id) throw badRequest('This email already has portal access under a different customer account');
    portalUserId = existing.id;
  } else {
    const u = await ctx.tx.one<{ id: string }>(
      `insert into portal_users (tenant_id, account_id, email, full_name, status) values ($1, $2, $3, $4, 'invited') returning id`,
      [ctx.tenantId, project.account_id, email, input.fullName?.trim() || null],
    );
    portalUserId = u!.id;
    inviteToken = await issueToken(ctx.tx, ctx.tenantId, portalUserId, 'invite');
  }
  await ctx.tx.query(
    `insert into portal_project_members (tenant_id, project_id, portal_user_id, role) values ($1, $2, $3, $4)
       on conflict (tenant_id, project_id, portal_user_id) do update set role = excluded.role`,
    [ctx.tenantId, projectId, portalUserId, role],
  );
  return { portalUserId, email, role, inviteToken, invited: inviteToken != null };
}

export async function setProjectClientRole(ctx: RecordCtx, projectId: string, portalUserId: string, role: PortalRole) {
  await projectAccess(ctx, projectId, 'manage');
  if (!CLIENT_ROLES.includes(role)) throw badRequest('Unknown role');
  const r = await ctx.tx.one<{ portal_user_id: string }>(`update portal_project_members set role = $4 where tenant_id = $1 and project_id = $2 and portal_user_id = $3 returning portal_user_id`, [ctx.tenantId, projectId, portalUserId, role]);
  if (!r) throw notFound('This client is not on the project');
  return { portalUserId, role };
}

/** Remove a client's access to one project. Their portal login and any other projects are untouched. */
export async function removeProjectClient(ctx: RecordCtx, projectId: string, portalUserId: string) {
  await projectAccess(ctx, projectId, 'manage');
  await ctx.tx.query(`delete from portal_project_members where tenant_id = $1 and project_id = $2 and portal_user_id = $3`, [ctx.tenantId, projectId, portalUserId]);
  return { ok: true };
}

/** A fresh one-time link for a client who hasn't set a password yet (invite) or needs a reset. */
export async function reinviteProjectClient(ctx: RecordCtx, projectId: string, portalUserId: string) {
  await projectAccess(ctx, projectId, 'manage');
  const u = await ctx.tx.one<{ id: string; status: string }>(
    `select u.id, u.status from portal_users u join portal_project_members m on m.tenant_id = u.tenant_id and m.portal_user_id = u.id
      where u.tenant_id = $1 and m.project_id = $2 and u.id = $3`,
    [ctx.tenantId, projectId, portalUserId],
  );
  if (!u) throw notFound('This client is not on the project');
  return { portalUserId, kind: u.status === 'active' ? 'reset' : 'invite', token: await issueToken(ctx.tx, ctx.tenantId, portalUserId, u.status === 'active' ? 'reset' : 'invite') };
}

/* ─────────────────────────── portal (customer) side ─────────────────────────── */

/** Exchange an invite/reset token for a password; activates the account. */
export async function portalSetPassword(db: Db, tenantId: string, tokenPlain: string, password: string) {
  const policy = passwordPolicyError(password);
  if (policy) throw badRequest(policy);
  const hash = await sha256Hex(tokenPlain);
  return db.tx({ tenantId }, async (tx) => {
    const row = await tx.one<{ id: string; portal_user_id: string }>(
      `select id, portal_user_id from portal_tokens where tenant_id = $1 and token_hash = $2 and used_at is null and expires_at > now() for update`,
      [tenantId, hash],
    );
    if (!row) throw badRequest('This link is invalid or has expired. Ask for a new one.');
    await tx.query(`update portal_tokens set used_at = now() where tenant_id = $1 and id = $2`, [tenantId, row.id]);
    await tx.query(`update portal_users set password_hash = $3, status = 'active', failed_logins = 0, locked_until = null where tenant_id = $1 and id = $2`, [tenantId, row.portal_user_id, await hashPassword(password)]);
    return { ok: true };
  });
}

export async function portalLogin(env: Env, db: Db, tenantId: string, email: string, password: string, meta: { ua?: string | null; ip?: string | null }, code?: string | null) {
  const fail = unauthorized(`Invalid email or password. After ${MAX_FAILED} failed attempts sign-in is paused for ${LOCK_MINUTES} minutes.`);
  const result = await db.tx({ tenantId }, async (tx) => {
    const u = await tx.one<{ id: string; account_id: string; password_hash: string | null; status: string; full_name: string | null; locked_until: Date | null; failed_logins: number; totp_enabled: boolean; totp_secret: string | null; totp_last_step: string | number | null; totp_recovery_hashes: string[] }>(
      `select id, account_id, password_hash, status, full_name, locked_until, failed_logins, totp_enabled, totp_secret, totp_last_step, totp_recovery_hashes from portal_users where tenant_id = $1 and lower(email) = $2 for update`,
      [tenantId, email.trim().toLowerCase()],
    );
    if (u && (u.locked_until && new Date(u.locked_until).getTime() > Date.now())) throw fail;
    const ok = u && u.status === 'active' && (await verifyPassword(password, u.password_hash));
    if (!ok) {
      if (u) {
        await tx.query(
          `update portal_users set failed_logins = failed_logins + 1, locked_until = case when failed_logins + 1 >= $3 then now() + make_interval(mins => $4) else locked_until end where tenant_id = $1 and id = $2`,
          [tenantId, u.id, MAX_FAILED, LOCK_MINUTES],
        );
      }
      throw fail;
    }
    // password ok — if the client turned on an authenticator, require a code before issuing a session
    if (u.totp_enabled) {
      if (!code) return { mfaRequired: true as const };
      if (!(await verifyPortalTotp(env, tenantId, u, code, tx))) throw unauthorized('That code is not right. Enter the current 6-digit code or a recovery code.');
    }
    await tx.query(`update portal_users set failed_logins = 0, locked_until = null, last_login_at = now() where tenant_id = $1 and id = $2`, [tenantId, u.id]);
    const refresh = randomToken(32);
    const s = await tx.one<{ id: string }>(
      `insert into portal_sessions (tenant_id, portal_user_id, refresh_hash, expires_at, user_agent, ip) values ($1, $2, $3, now() + make_interval(secs => $4), $5, $6) returning id`,
      [tenantId, u.id, await sha256Hex(refresh), REFRESH_TTL_SECONDS, meta.ua?.slice(0, 300) ?? null, meta.ip ?? null],
    );
    const token = await signPortalToken(env.JWT_SECRET, { sub: u.id, tid: tenantId, acc: u.account_id, sid: s!.id });
    await logClientActivity(tx, tenantId, u.id, 'login', 'portal');
    return { mfaRequired: false as const, token, refresh, accountId: u.account_id, userId: u.id, name: u.full_name };
  });
  if (result.mfaRequired) return { mfaRequired: true as const };
  return { accessToken: result.token, refresh: result.refresh, user: { id: result.userId, name: result.name, accountId: result.accountId } };
}

/** Rotate a portal refresh token and issue a fresh access token (mirrors the staff refresh flow). */
export async function portalRefresh(env: Env, db: Db, tenantId: string, refreshPlain: string) {
  const hash = await sha256Hex(refreshPlain);
  return db.tx({ tenantId }, async (tx) => {
    const s = await tx.one<{ id: string; portal_user_id: string; account_id: string }>(
      `select s.id, s.portal_user_id, u.account_id
         from portal_sessions s join portal_users u on u.tenant_id = s.tenant_id and u.id = s.portal_user_id
        where s.tenant_id = $1 and s.refresh_hash = $2 and s.revoked_at is null and s.expires_at > now() and u.status = 'active' for update`,
      [tenantId, hash],
    );
    if (!s) throw unauthorized('Your portal session has ended. Please sign in again.');
    const refresh = randomToken(32);
    await tx.query(`update portal_sessions set refresh_hash = $3, expires_at = now() + make_interval(secs => $4) where tenant_id = $1 and id = $2`, [tenantId, s.id, await sha256Hex(refresh), REFRESH_TTL_SECONDS]);
    const accessToken = await signPortalToken(env.JWT_SECRET, { sub: s.portal_user_id, tid: tenantId, acc: s.account_id, sid: s.id });
    return { accessToken, refresh };
  });
}

/** Verify a portal access token and that its session is still live. */
export async function portalFromToken(env: Env, db: Db, tenantId: string, token: string): Promise<PortalPrincipal> {
  let claims;
  try {
    claims = await verifyPortalToken(env.JWT_SECRET, token, tenantId);
  } catch {
    throw unauthorized('Your portal session is invalid or has expired');
  }
  const live = await db.tx({ tenantId, readOnly: true }, (tx) =>
    tx.one<{ id: string }>(`select s.id from portal_sessions s join portal_users u on u.tenant_id = s.tenant_id and u.id = s.portal_user_id
      where s.tenant_id = $1 and s.id = $2 and s.revoked_at is null and s.expires_at > now() and u.status = 'active'`, [tenantId, claims.sid]),
  );
  if (!live) throw unauthorized('Your portal session has ended. Please sign in again.');
  return { portalUserId: claims.sub, accountId: claims.acc, sessionId: claims.sid, tenantId };
}

export async function portalLogout(db: Db, p: PortalPrincipal) {
  await db.tx({ tenantId: p.tenantId }, (tx) => tx.query(`update portal_sessions set revoked_at = now() where tenant_id = $1 and id = $2 and revoked_at is null`, [p.tenantId, p.sessionId]));
  return { ok: true };
}

export async function portalMe(tx: Tx, p: PortalPrincipal) {
  const u = await tx.one<{ id: string; email: string; full_name: string | null; account_id: string; totp_enabled: boolean }>(`select id, email, full_name, account_id, totp_enabled from portal_users where tenant_id = $1 and id = $2`, [p.tenantId, p.portalUserId]);
  if (!u) throw notFound('Portal user not found');
  const acc = await tx.one<{ name: string }>(`select name from accounts where tenant_id = $1 and id = $2`, [p.tenantId, p.accountId]);
  return { id: u.id, email: u.email, name: u.full_name, mfaEnabled: u.totp_enabled, account: { id: u.account_id, name: acc?.name ?? null } };
}

/**
 * Admin "View as" for an external client: mint a portal session for a portal user so a staff admin can
 * open /customer-portal as them. Caller MUST have already checked the admin is allowed (see view-as route);
 * this only creates the session and returns the raw refresh token for the portal cookie. Audited upstream.
 */
export async function adminMintPortalSession(db: Db, tenantId: string, portalUserId: string, meta: { ua?: string | null; ip?: string | null }) {
  return db.tx({ tenantId }, async (tx) => {
    const u = await tx.one<{ id: string; account_id: string; status: string; full_name: string | null; email: string }>(`select id, account_id, status, full_name, email from portal_users where tenant_id = $1 and id = $2`, [tenantId, portalUserId]);
    if (!u) throw notFound('Client not found');
    // an admin may preview the portal as a client who hasn't activated yet (to check what they'll see);
    // only a disabled client is off-limits.
    if (u.status === 'disabled') throw badRequest('That client is disabled');
    const refresh = randomToken(32);
    await tx.query(
      `insert into portal_sessions (tenant_id, portal_user_id, refresh_hash, expires_at, user_agent, ip) values ($1, $2, $3, now() + make_interval(secs => $4), $5, $6)`,
      [tenantId, u.id, await sha256Hex(refresh), REFRESH_TTL_SECONDS, meta.ua?.slice(0, 300) ?? null, meta.ip ?? null],
    );
    return { refresh, name: u.full_name ?? u.email };
  });
}

/* ─────────────────────────── portal self-service TOTP (optional) ─────────────────────────── */

const portalMfaAad = (tenantId: string, portalUserId: string) => `${tenantId}:portal:${portalUserId}:mfa`;

type PortalTotpRow = { id: string; totp_secret: string | null; totp_last_step: string | number | null; totp_recovery_hashes: string[] };

/** Verify a 6-digit TOTP (with replay guard) or a one-time recovery code. Consumes what it uses. */
async function verifyPortalTotp(env: Env, tenantId: string, u: PortalTotpRow, code: string, tx: Tx): Promise<boolean> {
  const c = code.replace(/\s+/g, '');
  if (/^\d{6}$/.test(c) && u.totp_secret && env.DATA_ENCRYPTION_KEY) {
    const secret = await decryptSecret(env.DATA_ENCRYPTION_KEY, u.totp_secret, portalMfaAad(tenantId, u.id));
    const step = await verifyTotp(secret, c);
    if (step === null) return false;
    if (u.totp_last_step !== null && step <= Number(u.totp_last_step)) return false; // already used
    await tx.query(`update portal_users set totp_last_step = $3 where tenant_id = $1 and id = $2`, [tenantId, u.id, step]);
    return true;
  }
  const h = await sha256Hex(c);
  if ((u.totp_recovery_hashes ?? []).includes(h)) {
    await tx.query(`update portal_users set totp_recovery_hashes = array_remove(totp_recovery_hashes, $3) where tenant_id = $1 and id = $2`, [tenantId, u.id, h]);
    return true;
  }
  return false;
}

/** Begin enrolment: store a pending (not-yet-enabled) secret and return it + an otpauth:// URI for the QR. */
export async function portalMfaSetup(env: Env, db: Db, p: PortalPrincipal) {
  if (!env.DATA_ENCRYPTION_KEY) throw badRequest('An authenticator app is not available on this workspace yet');
  const u = await db.tx({ tenantId: p.tenantId, readOnly: true }, (tx) => tx.one<{ email: string; totp_enabled: boolean }>(`select email, totp_enabled from portal_users where tenant_id = $1 and id = $2`, [p.tenantId, p.portalUserId]));
  if (!u) throw notFound('Portal user not found');
  if (u.totp_enabled) throw badRequest('An authenticator is already on');
  const secret = newTotpSecret();
  const cipher = await encryptSecret(env.DATA_ENCRYPTION_KEY, secret, portalMfaAad(p.tenantId, p.portalUserId));
  await db.tx({ tenantId: p.tenantId }, (tx) => tx.query(`update portal_users set totp_secret = $3, totp_last_step = null where tenant_id = $1 and id = $2 and totp_enabled = false`, [p.tenantId, p.portalUserId, cipher]));
  return { secret, uri: otpauthUri(secret, u.email, 'SanchalanOS portal') };
}

/** Confirm enrolment with a code; turns it on and returns one-time recovery codes (shown once). */
export async function portalMfaEnable(env: Env, db: Db, p: PortalPrincipal, code: string) {
  return db.tx({ tenantId: p.tenantId }, async (tx) => {
    const u = await tx.one<PortalTotpRow & { totp_enabled: boolean }>(`select id, totp_enabled, totp_secret, totp_last_step, totp_recovery_hashes from portal_users where tenant_id = $1 and id = $2 for update`, [p.tenantId, p.portalUserId]);
    if (!u) throw notFound('Portal user not found');
    if (u.totp_enabled) throw badRequest('An authenticator is already on');
    if (!u.totp_secret) throw badRequest('Start the setup first');
    if (!(await verifyPortalTotp(env, p.tenantId, u, code, tx))) throw badRequest('That code is not right — enter the current 6-digit code from your app');
    const codes = recoveryCodes();
    await tx.query(`update portal_users set totp_enabled = true, totp_recovery_hashes = $3 where tenant_id = $1 and id = $2`, [p.tenantId, p.portalUserId, await Promise.all(codes.map((x) => sha256Hex(x)))]);
    return { recoveryCodes: codes };
  });
}

/** Turn the authenticator off. Requires a current code or a recovery code so a stray session can't. */
export async function portalMfaDisable(env: Env, db: Db, p: PortalPrincipal, code: string) {
  return db.tx({ tenantId: p.tenantId }, async (tx) => {
    const u = await tx.one<PortalTotpRow & { totp_enabled: boolean }>(`select id, totp_enabled, totp_secret, totp_last_step, totp_recovery_hashes from portal_users where tenant_id = $1 and id = $2 for update`, [p.tenantId, p.portalUserId]);
    if (!u || !u.totp_enabled) throw badRequest('Two-factor is not on');
    if (!(await verifyPortalTotp(env, p.tenantId, u, code, tx))) throw badRequest('Enter a current code or a recovery code to turn it off');
    await tx.query(`update portal_users set totp_enabled = false, totp_secret = null, totp_recovery_hashes = '{}', totp_last_step = null where tenant_id = $1 and id = $2`, [p.tenantId, p.portalUserId]);
    return { ok: true };
  });
}

/** The customer's own invoices (issued only — never drafts). Scoped hard to the portal user's account. */
export async function portalInvoices(tx: Tx, p: PortalPrincipal) {
  return tx.query<Record<string, unknown>>(
    `select id, invoice_number, doc_type, invoice_date, due_date, status, grand_total::float8 as grand_total, balance_due::float8 as balance_due, currency
       from invoices
      where tenant_id = $1 and account_id = $2 and deleted_at is null and doc_type in ('tax_invoice', 'credit_note') and status <> 'draft' and status <> 'cancelled'
      order by invoice_date desc, invoice_number desc`,
    [p.tenantId, p.accountId],
  );
}

/* orders & delivery */
export async function portalOrders(tx: Tx, p: PortalPrincipal) {
  return tx.query<Record<string, unknown>>(
    `select id, order_number, status, fulfilment_status, payment_status, order_date, expected_delivery_date, grand_total::float8 as grand_total, currency
       from sales_orders where tenant_id = $1 and account_id = $2 and deleted_at is null and status <> 'draft'
      order by order_date desc, order_number desc`,
    [p.tenantId, p.accountId],
  );
}
export async function portalOrder(tx: Tx, p: PortalPrincipal, id: string) {
  const o = await tx.one<Record<string, unknown>>(
    `select id, order_number, status, fulfilment_status, payment_status, order_date, expected_delivery_date, grand_total::float8 as grand_total, currency, notes
       from sales_orders where tenant_id = $1 and account_id = $2 and id = $3 and deleted_at is null and status <> 'draft'`,
    [p.tenantId, p.accountId, id],
  );
  if (!o) throw notFound('Order not found');
  const lines = await tx.query(`select name, quantity::float8 as quantity, unit_price::float8 as unit_price, line_total::float8 as line_total from sales_order_lines where tenant_id = $1 and order_id = $2 order by position`, [p.tenantId, id]);
  return { ...o, lines };
}

/* support tickets */
export async function portalTickets(tx: Tx, p: PortalPrincipal) {
  return tx.query<Record<string, unknown>>(
    `select id, ticket_number, name, status, priority, created_at from tickets where tenant_id = $1 and account_id = $2 and deleted_at is null order by created_at desc`,
    [p.tenantId, p.accountId],
  );
}
export async function portalTicket(tx: Tx, p: PortalPrincipal, id: string) {
  const t = await tx.one<Record<string, unknown>>(`select id, ticket_number, name, status, priority, description, created_at from tickets where tenant_id = $1 and account_id = $2 and id = $3 and deleted_at is null`, [p.tenantId, p.accountId, id]);
  if (!t) throw notFound('Ticket not found');
  return t;
}
export async function portalCreateTicket(tx: Tx, p: PortalPrincipal, input: { subject: string; description?: string | null; priority?: string | null }) {
  const subject = input.subject.trim();
  if (!subject) throw badRequest('A subject is required');
  const priority = ['low', 'normal', 'high', 'urgent'].includes(input.priority ?? '') ? input.priority : 'normal';
  const number = await nextDocumentNumber({ tx, tenantId: p.tenantId }, 'ticket');
  const r = await tx.one<{ id: string }>(
    `insert into tickets (tenant_id, ticket_number, name, description, priority, status, channel, account_id)
     values ($1, $2, $3, $4, $5, 'new', 'web', $6) returning id`,
    [p.tenantId, number, subject.slice(0, 200), (input.description ?? '').slice(0, 10000) || null, priority, p.accountId],
  );
  return { id: r!.id, ticketNumber: number };
}

/* documents — files attached to the customer's own account, invoices and orders */
export async function portalDocuments(tx: Tx, p: PortalPrincipal) {
  return tx.query<Record<string, unknown>>(
    `select f.id, f.name, f.content_type, f.size_bytes::float8 as size, f.kind, f.object_key, f.created_at
       from files f
      where f.tenant_id = $1 and f.deleted_at is null
        and ( (f.object_key = 'account' and f.record_id = $2)
           or (f.object_key = 'invoice' and f.record_id in (select id from invoices where tenant_id = $1 and account_id = $2 and deleted_at is null and status <> 'draft'))
           or (f.object_key = 'sales_order' and f.record_id in (select id from sales_orders where tenant_id = $1 and account_id = $2 and deleted_at is null and status <> 'draft')) )
      order by f.created_at desc`,
    [p.tenantId, p.accountId],
  );
}
/** Verify a file is within this customer's scope before handing back a short-lived download URL. */
export async function portalFileUrl(env: Env, db: Db, p: PortalPrincipal, fileId: string): Promise<string> {
  const ok = await db.tx({ tenantId: p.tenantId, readOnly: true }, (tx) =>
    tx.one<{ id: string }>(
      `select f.id from files f where f.tenant_id = $1 and f.id = $3 and f.deleted_at is null
        and ( (f.object_key = 'account' and f.record_id = $2)
           or (f.object_key = 'invoice' and f.record_id in (select id from invoices where tenant_id = $1 and account_id = $2))
           or (f.object_key = 'sales_order' and f.record_id in (select id from sales_orders where tenant_id = $1 and account_id = $2)) )`,
      [p.tenantId, p.accountId, fileId],
    ),
  );
  if (!ok) throw notFound('Document not found');
  return signedFileUrl(env, p.tenantId, fileId, false);
}

export async function portalInvoice(tx: Tx, p: PortalPrincipal, id: string) {
  const inv = await tx.one<Record<string, unknown>>(
    `select id, invoice_number, doc_type, invoice_date, due_date, status, grand_total::float8 as grand_total, balance_due::float8 as balance_due, currency, buyer_name, notes, terms
       from invoices where tenant_id = $1 and account_id = $2 and id = $3 and deleted_at is null and status <> 'draft'`,
    [p.tenantId, p.accountId, id],
  );
  if (!inv) throw notFound('Invoice not found');
  const lines = await tx.query(
    `select name, hsn_sac, quantity::float8 as quantity, unit_price::float8 as unit_price, line_total::float8 as line_total from invoice_lines where tenant_id = $1 and order_id = $2 order by position`,
    [p.tenantId, id],
  );
  return { ...inv, lines };
}
