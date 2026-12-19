/**
 * Cloud connections for AI delivery: per-project (or workspace-wide) credentials for a cloud
 * provider. Secret fields are encrypted with DATA_ENCRYPTION_KEY (AES-256-GCM, tenant bound as
 * AAD) and never returned over the API — only non-secret meta and a masked summary are. The
 * provisioning step decrypts them server-side to generate IaC and, behind an approve gate, apply it.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { hasAdmin } from '@synapse/shared';
import { badRequest, forbidden, notFound } from '../lib/errors';
import { projectAccess } from './projects';
import type { RecordCtx } from './records';

type Field = { name: string; label: string; secret?: boolean; required?: boolean; placeholder?: string };

export const CLOUD_PROVIDERS: Record<string, { label: string; fields: Field[] }> = {
  aws: { label: 'Amazon Web Services', fields: [
    { name: 'access_key_id', label: 'Access key ID', required: true },
    { name: 'secret_access_key', label: 'Secret access key', secret: true, required: true },
    { name: 'region', label: 'Default region', placeholder: 'ap-south-1' },
  ] },
  azure: { label: 'Microsoft Azure', fields: [
    { name: 'tenant_id', label: 'Directory (tenant) ID', required: true },
    { name: 'client_id', label: 'Client ID', required: true },
    { name: 'client_secret', label: 'Client secret', secret: true, required: true },
    { name: 'subscription_id', label: 'Subscription ID', required: true },
  ] },
  gcp: { label: 'Google Cloud', fields: [
    { name: 'project_id', label: 'Project ID', required: true },
    { name: 'service_account_json', label: 'Service account key (JSON)', secret: true, required: true },
  ] },
  cloudflare: { label: 'Cloudflare', fields: [
    { name: 'account_id', label: 'Account ID', required: true },
    { name: 'api_token', label: 'API token', secret: true, required: true },
  ] },
  neon: { label: 'Neon Postgres', fields: [
    { name: 'api_key', label: 'API key', secret: true, required: true },
    { name: 'project_id', label: 'Neon project ID' },
  ] },
  oracle: { label: 'Oracle Cloud (OCI)', fields: [
    { name: 'tenancy_ocid', label: 'Tenancy OCID', required: true },
    { name: 'user_ocid', label: 'User OCID', required: true },
    { name: 'fingerprint', label: 'Key fingerprint', required: true },
    { name: 'private_key', label: 'API private key (PEM)', secret: true, required: true },
    { name: 'region', label: 'Region', placeholder: 'ap-mumbai-1' },
  ] },
  digitalocean: { label: 'DigitalOcean', fields: [
    { name: 'api_token', label: 'API token', secret: true, required: true },
  ] },
  vercel: { label: 'Vercel', fields: [
    { name: 'api_token', label: 'API token', secret: true, required: true },
    { name: 'team_id', label: 'Team ID' },
  ] },
  github: { label: 'GitHub', fields: [
    { name: 'token', label: 'Personal access token (repo scope)', secret: true, required: true },
    { name: 'owner', label: 'Org or user (blank = your account)' },
    { name: 'base_url', label: 'API base URL (GitHub Enterprise)', placeholder: 'https://api.github.com' },
  ] },
  gitlab: { label: 'GitLab', fields: [
    { name: 'token', label: 'Personal access token (api scope)', secret: true, required: true },
    { name: 'namespace_id', label: 'Namespace / group ID (blank = your namespace)' },
    { name: 'base_url', label: 'Base URL (self-managed)', placeholder: 'https://gitlab.com' },
  ] },
  codemagic: { label: 'Codemagic (Flutter CI)', fields: [
    { name: 'api_token', label: 'Codemagic API token', secret: true, required: true },
    { name: 'app_id', label: 'Codemagic app ID' },
  ] },
  google_play: { label: 'Google Play (Android)', fields: [
    { name: 'service_account_json', label: 'Play Console service-account key (JSON)', secret: true, required: true },
    { name: 'package_name', label: 'App package name', placeholder: 'in.hrpai.ludoverse' },
    { name: 'track', label: 'Release track', placeholder: 'internal / alpha / beta / production' },
  ] },
  app_store: { label: 'Apple App Store (iOS)', fields: [
    { name: 'issuer_id', label: 'App Store Connect issuer ID', required: true },
    { name: 'key_id', label: 'API key ID', required: true },
    { name: 'private_key', label: 'App Store Connect API key (.p8)', secret: true, required: true },
    { name: 'bundle_id', label: 'App bundle ID', placeholder: 'in.hrpai.ludoverse' },
  ] },
  local: { label: 'Local machine (run & verify)', fields: [
    { name: 'url', label: 'Local app URL', placeholder: 'http://localhost:5173 / exp://…' },
    { name: 'run_command', label: 'Run command', placeholder: 'pnpm dev / npx expo start' },
    { name: 'platform', label: 'Platform', placeholder: 'android / ios / web' },
  ] },
  other: { label: 'Other / custom', fields: [
    { name: 'endpoint', label: 'API endpoint' },
    { name: 'token', label: 'Token / key', secret: true },
  ] },
};

export function cloudProviders() {
  return Object.entries(CLOUD_PROVIDERS).map(([key, p]) => ({ key, label: p.label, fields: p.fields }));
}

export const connectionSchema = z.object({
  provider: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(80),
  credentials: z.record(z.string(), z.string()).default({}),
  meta: z.record(z.string(), z.string()).default({}),
});

type Row = { id: string; project_id: string | null; provider: string; label: string; auth_enc: string | null; meta: Record<string, string>; status: string; status_note: string | null; last_checked_at: string | null; created_at: string };

const mask = (r: Row) => ({ id: r.id, projectId: r.project_id, provider: r.provider, label: r.label, meta: r.meta ?? {}, status: r.status, statusNote: r.status_note, lastCheckedAt: r.last_checked_at, createdAt: r.created_at });

export async function listConnections(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'member');
  const rows = await ctx.tx.query<Row>(
    `select * from cloud_connections where tenant_id = $1 and (project_id = $2 or project_id is null) order by created_at desc`,
    [ctx.tenantId, projectId],
  );
  return { items: rows.map(mask), providers: cloudProviders() };
}

export async function createConnection(ctx: RecordCtx, env: Env, projectId: string, input: z.infer<typeof connectionSchema>) {
  await projectAccess(ctx, projectId, 'member');
  const prov = CLOUD_PROVIDERS[input.provider];
  if (!prov) throw badRequest('Unknown cloud provider');
  for (const f of prov.fields) if (f.required && !String(input.credentials[f.name] ?? '').trim()) throw badRequest(`${f.label} is required`);
  if (!env.DATA_ENCRYPTION_KEY) throw badRequest('Secret storage is not configured on this server (DATA_ENCRYPTION_KEY).');
  const secretNames = new Set(prov.fields.filter((f) => f.secret).map((f) => f.name));
  const secret: Record<string, string> = {};
  const meta: Record<string, string> = { ...input.meta };
  for (const [k, v] of Object.entries(input.credentials)) {
    if (!String(v).trim()) continue;
    if (secretNames.has(k)) secret[k] = v;
    else meta[k] = v;
  }
  const authEnc = Object.keys(secret).length ? await encryptSecret(env.DATA_ENCRYPTION_KEY, JSON.stringify(secret), ctx.tenantId) : null;
  const r = await ctx.tx.one<Row>(
    `insert into cloud_connections (tenant_id, project_id, provider, label, auth_enc, meta) values ($1,$2,$3,$4,$5,$6) returning *`,
    [ctx.tenantId, projectId, input.provider, input.label.trim(), authEnc, JSON.stringify(meta)],
  );
  return mask(r!);
}

export async function deleteConnection(ctx: RecordCtx, connId: string) {
  const r = await ctx.tx.one<{ project_id: string | null }>(`select project_id from cloud_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, connId]);
  if (!r) throw notFound('Connection not found');
  if (r.project_id) await projectAccess(ctx, r.project_id, 'member');
  await ctx.tx.query(`delete from cloud_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, connId]);
  return { ok: true };
}

/** Internal only: decrypt the secret credentials for a provisioning step. Never exposed over the API. */
export async function connectionCredentials(ctx: RecordCtx, env: Env, connId: string): Promise<{ provider: string; label: string; meta: Record<string, string>; secret: Record<string, string> }> {
  const r = await ctx.tx.one<Row>(`select * from cloud_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, connId]);
  if (!r) throw notFound('Connection not found');
  if (r.project_id) await projectAccess(ctx, r.project_id, 'member');
  let secret: Record<string, string> = {};
  if (r.auth_enc && env.DATA_ENCRYPTION_KEY) {
    try {
      secret = JSON.parse(await decryptSecret(env.DATA_ENCRYPTION_KEY, r.auth_enc, ctx.tenantId));
    } catch {
      throw badRequest('Could not decrypt the stored credentials (DATA_ENCRYPTION_KEY changed?)');
    }
  }
  return { provider: r.provider, label: r.label, meta: r.meta ?? {}, secret };
}


export const createRepoSchema = z.object({
  connectionId: z.string().uuid(),
  name: z.string().trim().min(1).max(100),
  visibility: z.enum(['private', 'public', 'internal']).default('private'),
  description: z.string().trim().max(500).optional(),
  link: z.boolean().default(true),
});

/** Create a real GitHub/GitLab repository using a stored connection, then (GitHub) link it to the project. */
export async function createRepository(ctx: RecordCtx, env: Env, projectId: string, input: z.infer<typeof createRepoSchema>) {
  if (!hasAdmin(ctx.principal.permissions, 'projects')) throw forbidden('Only an admin can create a repository.');
  await projectAccess(ctx, projectId, 'manage');
  const conn = await connectionCredentials(ctx, env, input.connectionId);
  const name = input.name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!name) throw badRequest('Give a valid repository name (letters, numbers, dot, dash, underscore)');

  if (conn.provider === 'github') {
    const token = conn.secret.token;
    const owner = (conn.meta.owner || '').trim();
    const base = (conn.meta.base_url || 'https://api.github.com').replace(/\/+$/, '');
    const url = owner ? `${base}/orgs/${encodeURIComponent(owner)}/repos` : `${base}/user/repos`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'SanchalanOS', 'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, private: input.visibility !== 'public', description: input.description || undefined, auto_init: true }),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw badRequest(`GitHub: ${data?.message || `HTTP ${res.status}`}${data?.errors ? ` (${JSON.stringify(data.errors)})` : ''}`);
    const repo = { provider: 'github' as const, fullName: String(data.full_name), url: String(data.html_url), cloneUrl: String(data.clone_url), defaultBranch: String(data.default_branch || 'main') };
    let linked = false;
    if (input.link) {
      try {
        const cp = await import('./it/codepolicy');
        await cp.addRepo(ctx, projectId, { provider: 'github', repo: repo.fullName, defaultBranch: repo.defaultBranch, policy: 'off' });
        linked = true;
      } catch {
        /* linking is best-effort (e.g. the project already has a repo) */
      }
    }
    return { ...repo, linked };
  }

  if (conn.provider === 'gitlab') {
    const token = conn.secret.token;
    const base = (conn.meta.base_url || 'https://gitlab.com').replace(/\/+$/, '');
    const visibility = input.visibility === 'public' ? 'public' : input.visibility === 'internal' ? 'internal' : 'private';
    const body: Record<string, unknown> = { name, path: name, visibility, initialize_with_readme: true };
    if (conn.meta.namespace_id) body.namespace_id = Number(conn.meta.namespace_id);
    if (input.description) body.description = input.description;
    const res = await fetch(`${base}/api/v4/projects`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) throw badRequest(`GitLab: ${data?.message ? JSON.stringify(data.message) : `HTTP ${res.status}`}`);
    return { provider: 'gitlab' as const, fullName: String(data.path_with_namespace), url: String(data.web_url), cloneUrl: String(data.http_url_to_repo), defaultBranch: String(data.default_branch || 'main'), linked: false };
  }

  throw badRequest('That connection is not a GitHub or GitLab connection');
}
