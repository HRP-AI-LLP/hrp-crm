/**
 * Workforce SSO — generic OIDC (any provider: Entra ID, Google Workspace, Okta, or a custom OIDC IdP).
 * Optional and per-workspace; password + authenticator (TOTP) stays the default sign-in.
 *
 * Security: the authorize request carries a CSRF `state`, an OIDC `nonce`, and a PKCE challenge, all
 * stored server-side and consumed once at the callback. The id_token is verified with the provider's
 * JWKS (signature), issuer and audience via `jose`, and its nonce is checked. Just-in-time user
 * creation only happens when the workspace turned it on and the email's domain is allow-listed.
 */
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { hasAdmin } from '@synapse/shared';
import { badRequest, forbidden, notFound, unauthorized } from '../lib/errors';
import { decryptSecret, encryptSecret, randomToken } from '../lib/crypto';
import type { Env } from '../env';
import type { Tx } from '../lib/db';
import type { RecordCtx } from './records';
import { buildAuthnRedirect, type SamlSpConfig, spMetadata, validateSamlResponse } from './saml';

/** This SP's SAML identifiers, derived from the app origin (one per workspace host). */
function samlSp(origin: string, conn: { saml_entity_id: string | null; saml_sso_url: string | null; saml_cert: string | null }): SamlSpConfig {
  return {
    idpEntityId: conn.saml_entity_id ?? '',
    ssoUrl: conn.saml_sso_url ?? '',
    cert: conn.saml_cert ?? '',
    spEntityId: `${origin}/api/auth/sso/saml/metadata`,
    acsUrl: `${origin}/api/auth/sso/saml/acs`,
  };
}

/** SP metadata XML for a workspace host (handed to the IdP during setup). */
export function samlSpMetadata(origin: string): string {
  return spMetadata({ spEntityId: `${origin}/api/auth/sso/saml/metadata`, acsUrl: `${origin}/api/auth/sso/saml/acs` });
}

/** Resolve an SSO identity to a user, provisioning just-in-time when the workspace allows it. */
async function resolveOrProvision(
  tx: Tx,
  tenantId: string,
  email: string,
  name: string,
  conn: { auto_provision: boolean; default_role_id: string | null; allowed_domains: string[] },
): Promise<string> {
  const existing = await tx.one<{ id: string; status: string }>(`select id, status from users where tenant_id = $1 and lower(email) = $2`, [tenantId, email]);
  if (existing) {
    if (existing.status === 'disabled') throw forbidden('This account is disabled. Contact your administrator.');
    return existing.id;
  }
  if (!conn.auto_provision) throw forbidden('No SanchalanOS account exists for this email. Ask your administrator to invite you.');
  const domain = email.split('@')[1] ?? '';
  if (conn.allowed_domains.length && !conn.allowed_domains.includes(domain)) throw forbidden('Your email domain is not allowed to sign in automatically. Ask your administrator to invite you.');
  const u = await tx.one<{ id: string }>(`insert into users (tenant_id, email, full_name, status) values ($1, $2, $3, 'active') returning id`, [tenantId, email, name]);
  if (conn.default_role_id) await tx.query(`insert into user_roles (tenant_id, user_id, role_id) values ($1, $2, $3) on conflict do nothing`, [tenantId, u!.id, conn.default_role_id]);
  return u!.id;
}

function assertAdmin(ctx: RecordCtx) {
  if (!hasAdmin(ctx.principal.permissions, 'settings')) throw forbidden('Managing SSO needs the settings admin permission');
}

/** The data-encryption key is required to store/read an OIDC client secret. */
function encKey(env: Env): string {
  if (!env.DATA_ENCRYPTION_KEY) throw badRequest('SSO needs the server data-encryption key to be configured');
  return env.DATA_ENCRYPTION_KEY;
}

const b64url = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function pkce() {
  const verifier = randomToken(32);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(digest) };
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  issuer: string;
}
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
async function discover(issuer: string): Promise<Discovery> {
  const url = `${issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;
  const res = await fetch(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw badRequest(`Could not read the provider's OpenID configuration (${res.status})`);
  const d = (await res.json()) as Partial<Discovery>;
  if (!d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri) throw badRequest('The provider did not return a complete OpenID configuration');
  return d as Discovery;
}

/* ───────── admin (settings) ───────── */

export async function listSsoConnections(ctx: RecordCtx) {
  assertAdmin(ctx);
  return ctx.tx.query<{ id: string; label: string; protocol: string; issuer: string | null; client_id: string | null; saml_entity_id: string | null; saml_sso_url: string | null; enabled: boolean; auto_provision: boolean; default_role_id: string | null; allowed_domains: string[]; has_secret: boolean; has_cert: boolean }>(
    `select id, label, protocol, issuer, client_id, saml_entity_id, saml_sso_url, enabled, auto_provision, default_role_id, allowed_domains,
            client_secret_ciphertext is not null as has_secret, saml_cert is not null as has_cert
       from sso_connections where tenant_id = $1 order by created_at`,
    [ctx.tenantId],
  );
}

export interface SsoConnectionInput {
  label: string;
  protocol?: 'oidc' | 'saml';
  issuer?: string | null;
  clientId?: string | null;
  clientSecret?: string | null;
  samlEntityId?: string | null;
  samlSsoUrl?: string | null;
  samlCert?: string | null;
  enabled?: boolean;
  autoProvision?: boolean;
  defaultRoleId?: string | null;
  allowedDomains?: string[];
}

export async function createSsoConnection(ctx: RecordCtx, env: Env, input: SsoConnectionInput) {
  assertAdmin(ctx);
  if (!input.label.trim()) throw badRequest('A name is required');
  const protocol = input.protocol ?? 'oidc';
  if (protocol === 'oidc' && (!input.issuer || !input.clientId)) throw badRequest('OIDC needs an issuer URL and a client ID');
  if (protocol === 'saml' && (!input.samlEntityId || !input.samlSsoUrl || !input.samlCert)) throw badRequest('SAML needs the IdP entity ID, sign-on URL and signing certificate');
  const secret = input.clientSecret ? await encryptSecret(encKey(env), input.clientSecret, ctx.tenantId) : null;
  const r = await ctx.tx.one<{ id: string }>(
    `insert into sso_connections (tenant_id, label, protocol, issuer, client_id, client_secret_ciphertext, saml_entity_id, saml_sso_url, saml_cert, enabled, auto_provision, default_role_id, allowed_domains)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) returning id`,
    [ctx.tenantId, input.label.trim(), protocol, input.issuer?.trim() ?? null, input.clientId?.trim() ?? null, secret, input.samlEntityId?.trim() ?? null, input.samlSsoUrl?.trim() ?? null, input.samlCert?.trim() ?? null, input.enabled ?? false, input.autoProvision ?? false, input.defaultRoleId ?? null, normDomains(input.allowedDomains)],
  );
  return { id: r!.id };
}

export async function updateSsoConnection(ctx: RecordCtx, env: Env, id: string, input: Partial<SsoConnectionInput>) {
  assertAdmin(ctx);
  const cur = await ctx.tx.one<{ id: string }>(`select id from sso_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!cur) throw notFound('SSO connection not found');
  // only replace the secret/cert when a new one is supplied
  const secret = input.clientSecret ? await encryptSecret(encKey(env), input.clientSecret, ctx.tenantId) : null;
  await ctx.tx.query(
    `update sso_connections set
       label = coalesce($3, label),
       issuer = coalesce($4, issuer),
       client_id = coalesce($5, client_id),
       client_secret_ciphertext = case when $6 then $7 else client_secret_ciphertext end,
       enabled = coalesce($8, enabled),
       auto_provision = coalesce($9, auto_provision),
       default_role_id = case when $10 then $11 else default_role_id end,
       allowed_domains = coalesce($12, allowed_domains),
       saml_entity_id = coalesce($13, saml_entity_id),
       saml_sso_url = coalesce($14, saml_sso_url),
       saml_cert = case when $15 then $16 else saml_cert end
     where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id, input.label?.trim() ?? null, input.issuer?.trim() ?? null, input.clientId?.trim() ?? null, !!input.clientSecret, secret, input.enabled ?? null, input.autoProvision ?? null, input.defaultRoleId !== undefined, input.defaultRoleId ?? null, input.allowedDomains ? normDomains(input.allowedDomains) : null, input.samlEntityId?.trim() ?? null, input.samlSsoUrl?.trim() ?? null, !!input.samlCert, input.samlCert?.trim() ?? null],
  );
  return { id };
}

export async function deleteSsoConnection(ctx: RecordCtx, id: string) {
  assertAdmin(ctx);
  await ctx.tx.query(`delete from sso_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  return { id };
}

const normDomains = (d?: string[]) => (d ?? []).map((x) => x.trim().toLowerCase().replace(/^@/, '')).filter(Boolean).slice(0, 20);

/* ───────── sign-in flow (public) ───────── */

/** Enabled connections for the login screen (no secrets). */
export async function publicSsoConnections(tx: Tx, tenantId: string) {
  return tx.query<{ id: string; label: string; protocol: string }>(`select id, label, protocol from sso_connections where tenant_id = $1 and enabled order by label`, [tenantId]);
}

/** Build the IdP authorize URL and stash the per-attempt state. `origin` is this app's own origin. */
export async function ssoStart(env: Env, tx: Tx, tenantId: string, origin: string, connId: string, redirectTo: string | null): Promise<string> {
  const conn = await tx.one<{ id: string; protocol: string; issuer: string; client_id: string; saml_entity_id: string | null; saml_sso_url: string | null; saml_cert: string | null }>(
    `select id, protocol, issuer, client_id, saml_entity_id, saml_sso_url, saml_cert from sso_connections where tenant_id = $1 and id = $2 and enabled`,
    [tenantId, connId],
  );
  if (!conn) throw notFound('That sign-in method is not available');
  const redir = (redirectTo ?? '').slice(0, 300) || null;
  if (conn.protocol === 'saml') {
    const state = randomToken(24);
    const requestId = `_${randomToken(20)}`;
    await tx.query(
      `insert into sso_login_states (tenant_id, connection_id, state, request_id, redirect_to, expires_at) values ($1, $2, $3, $4, $5, now() + interval '10 minutes')`,
      [tenantId, conn.id, state, requestId, redir],
    );
    return buildAuthnRedirect(samlSp(origin, conn), requestId, state);
  }
  const d = await discover(conn.issuer);
  const { verifier, challenge } = await pkce();
  const state = randomToken(24);
  const nonce = randomToken(24);
  await tx.query(
    `insert into sso_login_states (tenant_id, connection_id, state, nonce, code_verifier, redirect_to, expires_at) values ($1, $2, $3, $4, $5, $6, now() + interval '10 minutes')`,
    [tenantId, conn.id, state, nonce, verifier, (redirectTo ?? '').slice(0, 300) || null],
  );
  const p = new URLSearchParams({ response_type: 'code', client_id: conn.client_id, redirect_uri: `${origin}/api/auth/sso/callback`, scope: 'openid email profile', state, nonce, code_challenge: challenge, code_challenge_method: 'S256' });
  return `${d.authorization_endpoint}?${p.toString()}`;
}

/** Handle the IdP redirect: validate state, verify the id_token, resolve/provision the user. Returns the user id. */
export async function ssoCallback(env: Env, tx: Tx, tenantId: string, origin: string, code: string, state: string): Promise<{ userId: string; redirectTo: string | null }> {
  const st = await tx.one<{ connection_id: string; nonce: string; code_verifier: string; redirect_to: string | null }>(
    `delete from sso_login_states where tenant_id = $1 and state = $2 and expires_at > now() returning connection_id, nonce, code_verifier, redirect_to`,
    [tenantId, state],
  );
  if (!st) throw unauthorized('This sign-in attempt has expired or is invalid. Please try again.');
  const conn = await tx.one<{ issuer: string; client_id: string; client_secret_ciphertext: string | null; auto_provision: boolean; default_role_id: string | null; allowed_domains: string[] }>(
    `select issuer, client_id, client_secret_ciphertext, auto_provision, default_role_id, allowed_domains from sso_connections where tenant_id = $1 and id = $2 and enabled`,
    [tenantId, st.connection_id],
  );
  if (!conn) throw unauthorized('That sign-in method is no longer available');
  const d = await discover(conn.issuer);
  const secret = conn.client_secret_ciphertext ? await decryptSecret(encKey(env), conn.client_secret_ciphertext, tenantId) : '';
  const body = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: `${origin}/api/auth/sso/callback`, client_id: conn.client_id, code_verifier: st.code_verifier });
  if (secret) body.set('client_secret', secret);
  const tokRes = await fetch(d.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body });
  if (!tokRes.ok) throw unauthorized('The identity provider rejected the sign-in');
  const tok = (await tokRes.json()) as { id_token?: string };
  if (!tok.id_token) throw unauthorized('No identity token was returned');
  let jwks = jwksCache.get(conn.issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(d.jwks_uri));
    jwksCache.set(conn.issuer, jwks);
  }
  let claims: Record<string, unknown>;
  try {
    const v = await jwtVerify(tok.id_token, jwks, { issuer: d.issuer, audience: conn.client_id });
    claims = v.payload as Record<string, unknown>;
  } catch {
    throw unauthorized('The identity token could not be verified');
  }
  if (claims.nonce !== st.nonce) throw unauthorized('The sign-in could not be verified (nonce mismatch)');
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
  if (!email || (claims.email_verified === false)) throw unauthorized('The provider did not supply a verified email');
  const name = typeof claims.name === 'string' ? claims.name : email;
  const userId = await resolveOrProvision(tx, tenantId, email, name, conn);
  return { userId, redirectTo: st.redirect_to };
}

/**
 * Handle a SAML HTTP-POST at the ACS: match the RelayState to our attempt, verify the signed
 * response against the IdP cert, then resolve/provision the user. Returns the user id.
 */
export async function samlAcs(env: Env, tx: Tx, tenantId: string, origin: string, samlResponseB64: string, relayState: string | null): Promise<{ userId: string; redirectTo: string | null }> {
  if (!relayState) throw unauthorized('This sign-in attempt is invalid. Please try again.');
  const st = await tx.one<{ connection_id: string; request_id: string | null; redirect_to: string | null }>(
    `delete from sso_login_states where tenant_id = $1 and state = $2 and expires_at > now() returning connection_id, request_id, redirect_to`,
    [tenantId, relayState],
  );
  if (!st) throw unauthorized('This sign-in attempt has expired or is invalid. Please try again.');
  const conn = await tx.one<{ protocol: string; saml_entity_id: string | null; saml_sso_url: string | null; saml_cert: string | null; auto_provision: boolean; default_role_id: string | null; allowed_domains: string[] }>(
    `select protocol, saml_entity_id, saml_sso_url, saml_cert, auto_provision, default_role_id, allowed_domains from sso_connections where tenant_id = $1 and id = $2 and enabled`,
    [tenantId, st.connection_id],
  );
  if (!conn || conn.protocol !== 'saml') throw unauthorized('That sign-in method is no longer available');
  const profile = validateSamlResponse(samlResponseB64, samlSp(origin, conn), st.request_id);
  const userId = await resolveOrProvision(tx, tenantId, profile.email, profile.name, conn);
  return { userId, redirectTo: st.redirect_to };
}
