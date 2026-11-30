/**
 * SCIM 2.0 provisioning — lets an IdP (Entra ID, Okta, …) create, update and deactivate users in a
 * workspace automatically. One bearer token per workspace; every operation is tenant-scoped.
 *
 * Deactivation (active=false, or DELETE) sets the user's status to 'disabled' rather than deleting the
 * row, so history and audit stay intact. Matching is by the IdP's externalId when present, else email.
 */
import { hasAdmin } from '@synapse/shared';
import { badRequest, forbidden } from '../lib/errors';
import { randomToken, sha256Hex } from '../lib/crypto';
import type { Db, Tx } from '../lib/db';
import type { RecordCtx } from './records';

export class ScimError extends Error {
  constructor(public status: number, message: string, public scimType?: string) {
    super(message);
  }
}

/* ───────── admin (settings) ───────── */

function assertAdmin(ctx: RecordCtx) {
  if (!hasAdmin(ctx.principal.permissions, 'settings')) throw forbidden('Managing SCIM needs the settings admin permission');
}

export async function getScimConfig(ctx: RecordCtx) {
  assertAdmin(ctx);
  const r = await ctx.tx.one<{ enabled: boolean; default_role_id: string | null; has_token: boolean }>(
    `select enabled, default_role_id, token_hash is not null as has_token from scim_config where tenant_id = $1`,
    [ctx.tenantId],
  );
  return r ?? { enabled: false, default_role_id: null, has_token: false };
}

export async function setScimConfig(ctx: RecordCtx, input: { enabled?: boolean; defaultRoleId?: string | null }) {
  assertAdmin(ctx);
  await ctx.tx.query(
    `insert into scim_config (tenant_id, enabled, default_role_id) values ($1, coalesce($2, false), $3)
     on conflict (tenant_id) do update set enabled = coalesce($2, scim_config.enabled), default_role_id = case when $4 then $3 else scim_config.default_role_id end`,
    [ctx.tenantId, input.enabled ?? null, input.defaultRoleId ?? null, input.defaultRoleId !== undefined],
  );
  return { ok: true };
}

/** Mint a new SCIM bearer token (shown once); rotating invalidates the old one. */
export async function rotateScimToken(ctx: RecordCtx) {
  assertAdmin(ctx);
  const token = `scim_${randomToken(32)}`;
  await ctx.tx.query(
    `insert into scim_config (tenant_id, token_hash, enabled) values ($1, $2, true)
     on conflict (tenant_id) do update set token_hash = $2, enabled = true`,
    [ctx.tenantId, await sha256Hex(token)],
  );
  return { token };
}

/* ───────── SCIM endpoint auth ───────── */

/** True when the bearer token matches this workspace's enabled SCIM token. */
export async function scimAuthorised(db: Db, tenantId: string, authorization: string | undefined): Promise<boolean> {
  const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : null;
  if (!token) return false;
  const hash = await sha256Hex(token);
  const row = await db.tx({ tenantId, readOnly: true }, (tx) => tx.one<{ token_hash: string | null }>(`select token_hash from scim_config where tenant_id = $1 and enabled`, [tenantId]));
  return !!row?.token_hash && row.token_hash === hash;
}

/* ───────── SCIM Users ───────── */

interface UserRow {
  id: string;
  email: string;
  full_name: string;
  status: string;
  scim_external_id: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function toScimUser(u: UserRow, base: string) {
  const iso = (d: string | Date) => (d instanceof Date ? d.toISOString() : new Date(d).toISOString());
  return {
    schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
    id: u.id,
    externalId: u.scim_external_id ?? undefined,
    userName: u.email,
    name: { formatted: u.full_name },
    displayName: u.full_name,
    active: u.status !== 'disabled',
    emails: [{ value: u.email, primary: true }],
    meta: { resourceType: 'User', created: iso(u.created_at), lastModified: iso(u.updated_at), location: `${base}/Users/${u.id}` },
  };
}

const SEL = `id, email, full_name, status, scim_external_id, created_at, updated_at`;

export async function scimListUsers(tx: Tx, tenantId: string, base: string, filter: string | null, startIndex: number, count: number) {
  // SCIM filters we support: userName eq "x" and externalId eq "x"
  let where = '';
  const params: unknown[] = [tenantId];
  const m = filter?.match(/^\s*(userName|externalId)\s+eq\s+"(.+)"\s*$/i);
  if (m) {
    const [, field, value] = m;
    where = field!.toLowerCase() === 'username' ? ` and lower(email) = lower($2)` : ` and scim_external_id = $2`;
    params.push(value!);
  }
  const total = await tx.one<{ n: string }>(`select count(*)::text as n from users where tenant_id = $1${where}`, params);
  const rows = await tx.query<UserRow>(`select ${SEL} from users where tenant_id = $1${where} order by created_at offset ${Math.max(0, startIndex - 1)} limit ${Math.min(count, 200)}`, params);
  return {
    schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
    totalResults: Number(total?.n ?? 0),
    startIndex,
    itemsPerPage: rows.length,
    Resources: rows.map((r) => toScimUser(r, base)),
  };
}

export async function scimGetUser(tx: Tx, tenantId: string, base: string, id: string) {
  const u = await tx.one<UserRow>(`select ${SEL} from users where tenant_id = $1 and id = $2`, [tenantId, id]);
  if (!u) throw new ScimError(404, 'User not found');
  return toScimUser(u, base);
}

function extract(body: Record<string, unknown>) {
  const name = (body.name ?? {}) as Record<string, unknown>;
  const emails = (body.emails ?? []) as { value?: string; primary?: boolean }[];
  const email = (typeof body.userName === 'string' && body.userName) || emails.find((e) => e.primary)?.value || emails[0]?.value || '';
  const full = (typeof name.formatted === 'string' && name.formatted) || [name.givenName, name.familyName].filter(Boolean).join(' ') || (typeof body.displayName === 'string' ? body.displayName : '') || email;
  return { email: String(email).trim().toLowerCase(), full: String(full).trim().slice(0, 160), externalId: typeof body.externalId === 'string' ? body.externalId : null, active: body.active !== false };
}

export async function scimCreateUser(tx: Tx, tenantId: string, base: string, body: Record<string, unknown>, defaultRoleId: string | null) {
  const u = extract(body);
  if (!u.email || !u.email.includes('@')) throw new ScimError(400, 'userName (email) is required', 'invalidValue');
  const existing = await tx.one<UserRow>(`select ${SEL} from users where tenant_id = $1 and (lower(email) = $2 or ($3::text is not null and scim_external_id = $3))`, [tenantId, u.email, u.externalId]);
  if (existing) throw new ScimError(409, 'A user with this userName already exists', 'uniqueness');
  const row = await tx.one<UserRow>(
    `insert into users (tenant_id, email, full_name, status, scim_external_id) values ($1, $2, $3, $4, $5) returning ${SEL}`,
    [tenantId, u.email, u.full || u.email, u.active ? 'active' : 'disabled', u.externalId],
  );
  if (defaultRoleId) await tx.query(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3) on conflict do nothing`, [tenantId, row!.id, defaultRoleId]);
  return toScimUser(row!, base);
}

export async function scimReplaceUser(tx: Tx, tenantId: string, base: string, id: string, body: Record<string, unknown>) {
  const u = extract(body);
  const row = await tx.one<UserRow>(
    `update users set email = coalesce(nullif($3, ''), email), full_name = coalesce(nullif($4, ''), full_name), status = $5, scim_external_id = coalesce($6, scim_external_id)
       where tenant_id = $1 and id = $2 returning ${SEL}`,
    [tenantId, id, u.email, u.full, u.active ? 'active' : 'disabled', u.externalId],
  );
  if (!row) throw new ScimError(404, 'User not found');
  return toScimUser(row, base);
}

/** PATCH — we honour the common case IdPs send: replace of `active` (de/reactivate), and name/email. */
export async function scimPatchUser(tx: Tx, tenantId: string, base: string, id: string, body: Record<string, unknown>) {
  const ops = (body.Operations ?? body.operations ?? []) as { op?: string; path?: string; value?: unknown }[];
  let status: string | null = null;
  let email: string | null = null;
  let full: string | null = null;
  for (const op of ops) {
    const kind = (op.op ?? '').toLowerCase();
    if (kind !== 'replace' && kind !== 'add') continue;
    if (op.path === 'active' || (op.value && typeof op.value === 'object' && 'active' in (op.value as object))) {
      const v = op.path === 'active' ? op.value : (op.value as Record<string, unknown>).active;
      status = v === false || v === 'False' || v === 'false' ? 'disabled' : 'active';
    }
    if (op.path === 'userName' && typeof op.value === 'string') email = op.value.trim().toLowerCase();
    if ((op.path === 'name.formatted' || op.path === 'displayName') && typeof op.value === 'string') full = op.value.trim().slice(0, 160);
  }
  const row = await tx.one<UserRow>(
    `update users set status = coalesce($3, status), email = coalesce($4, email), full_name = coalesce($5, full_name) where tenant_id = $1 and id = $2 returning ${SEL}`,
    [tenantId, id, status, email, full],
  );
  if (!row) throw new ScimError(404, 'User not found');
  return toScimUser(row, base);
}

/** SCIM DELETE deprovisions — we disable rather than delete, keeping history. */
export async function scimDeleteUser(tx: Tx, tenantId: string, id: string) {
  const row = await tx.one<{ id: string }>(`update users set status = 'disabled' where tenant_id = $1 and id = $2 returning id`, [tenantId, id]);
  if (!row) throw new ScimError(404, 'User not found');
}
