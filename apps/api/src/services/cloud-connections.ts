/**
 * Cloud connections for AI delivery: per-project (or workspace-wide) credentials for a cloud
 * provider. Secret fields are encrypted with DATA_ENCRYPTION_KEY (AES-256-GCM, tenant bound as
 * AAD) and never returned over the API — only non-secret meta and a masked summary are. The
 * provisioning step decrypts them server-side to generate IaC and, behind an approve gate, apply it.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { badRequest, notFound } from '../lib/errors';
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
  credentials: z.record(z.string()).default({}),
  meta: z.record(z.string()).default({}),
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
