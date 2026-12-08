/**
 * Live billing: the ACTUAL usage the providers report, pulled from their own APIs, to sit next to the
 * estimate on Settings → Usage & costs. This answers "why don't I see the real Cloudflare / Neon
 * numbers?" — the platform meters its own calls, but the authoritative figures live at the providers.
 *
 * Credentials come from either place, DB first:
 *  · the admin enters them in Settings (stored in usage_live_config; tokens encrypted with
 *    DATA_ENCRYPTION_KEY, account/project ids in clear as they are not secret), or
 *  · Worker secrets / env (CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, NEON_API_KEY +
 *    NEON_PROJECT_ID; CF_BILLING_API_TOKEN / CF_ACCOUNT_ID also accepted).
 *
 * Strictly read-only. Each provider call is wrapped so a missing credential, a network error or an
 * unexpected response degrades to a note/error on that one provider and never throws into the page.
 * No amounts are invented: we surface the provider's own reported units; the rupee value, where shown,
 * is those units priced with the editable price list.
 *  · Cloudflare — a token with *Account Analytics: Read*: the account's Workers requests/errors/
 *    subrequests for the current billing month, via the GraphQL Analytics API.
 *  · Neon — an API key: the project's compute/active time and stored/written/transferred bytes for the
 *    current consumption period, via GET /projects/{id}.
 */
import { z } from 'zod';
import type { Db } from '../lib/db';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import type { Env } from '../env';
import { getPrices, PLATFORM_KEY, type Prices } from './usage';

export type LiveCost = { inr: number; planFeeInr: number; meteredInr: number; currency: 'USD' | 'INR'; monthly: number; hint?: string };
export type LiveProvider = {
  vendor: 'cloudflare' | 'neon';
  label: string;
  configured: boolean;
  period: { from: string; to: string };
  usage?: Record<string, number>;
  cost?: LiveCost;
  note?: string;
  error?: string;
};

/** Which price-list service each provider's live units price against (live usage key → price-list unit key). */
const PRICING: Record<LiveProvider['vendor'], { service: string; map: Record<string, string> }> = {
  cloudflare: { service: 'workers', map: { request: 'request' } },
  neon: { service: 'neon', map: { stored_bytes: 'db_bytes' } },
};

/** Price a provider's live usage with the editable price list: plan fee + metered units it covers, in INR. */
function priceProvider(vendor: LiveProvider['vendor'], usage: Record<string, number>, prices: Prices): LiveCost | undefined {
  const spec = PRICING[vendor];
  const svc = prices.services[spec.service];
  if (!svc) return undefined;
  const toInr = (n: number) => (svc.currency === 'USD' ? n * prices.usdInr : n);
  let metered = 0;
  for (const [uk, qty] of Object.entries(usage)) {
    const unit = spec.map[uk] ? svc.units[spec.map[uk]!] : undefined;
    if (unit && qty > 0) metered += (Math.max(0, qty - (unit.free ?? 0)) / unit.per) * unit.price;
  }
  const planFeeInr = toInr(svc.monthly);
  const meteredInr = toInr(metered);
  const hint = svc.monthly === 0 ? `Set your ${svc.label} plan fee in the price list to include it here.` : undefined;
  return { inr: planFeeInr + meteredInr, planFeeInr, meteredInr, currency: svc.currency, monthly: svc.monthly, hint };
}
export type LiveBilling = { fetchedAt: string; providers: LiveProvider[] };

type Stored = { cloudflare_account_id?: string; neon_project_id?: string; cloudflare_token_ct?: string; neon_key_ct?: string };
type LiveCreds = { cfToken?: string; cfAccount?: string; neonKey?: string; neonProject?: string };

async function readStored(db: Db): Promise<Stored> {
  const r = await db.platform<{ data: Stored }>(`select data from usage_live_config where id = 1`);
  return r[0]?.data ?? {};
}

/** Decrypt a token stored in the config; a bad/absent ciphertext yields undefined (never throws). */
async function dec(env: Env, ct: string | undefined): Promise<string | undefined> {
  if (!ct || !env.DATA_ENCRYPTION_KEY) return undefined;
  try {
    return await decryptSecret(env.DATA_ENCRYPTION_KEY, ct, PLATFORM_KEY);
  } catch {
    return undefined;
  }
}

/** Effective credentials: whatever the admin saved in Settings, else the Worker's env/secrets. */
async function resolveCreds(env: Env, db: Db): Promise<LiveCreds> {
  const s = await readStored(db).catch(() => ({}) as Stored);
  return {
    cfToken: (await dec(env, s.cloudflare_token_ct)) || env.CLOUDFLARE_API_TOKEN || env.CF_BILLING_API_TOKEN,
    cfAccount: s.cloudflare_account_id || env.CLOUDFLARE_ACCOUNT_ID || env.CF_ACCOUNT_ID,
    neonKey: (await dec(env, s.neon_key_ct)) || env.NEON_API_KEY,
    neonProject: s.neon_project_id || env.NEON_PROJECT_ID,
  };
}

/** What the Settings form shows: whether each secret is set and where from, and the (non-secret) ids. */
export async function liveConfigStatus(env: Env, db: Db) {
  const s = await readStored(db).catch(() => ({}) as Stored);
  const cfTokenSource = s.cloudflare_token_ct ? 'saved' : env.CLOUDFLARE_API_TOKEN || env.CF_BILLING_API_TOKEN ? 'env' : 'none';
  const neonKeySource = s.neon_key_ct ? 'saved' : env.NEON_API_KEY ? 'env' : 'none';
  return {
    cloudflareTokenSource: cfTokenSource,
    neonKeySource,
    cloudflareAccountId: s.cloudflare_account_id ?? env.CLOUDFLARE_ACCOUNT_ID ?? env.CF_ACCOUNT_ID ?? '',
    neonProjectId: s.neon_project_id ?? env.NEON_PROJECT_ID ?? '',
    canStore: !!env.DATA_ENCRYPTION_KEY,
  };
}

export const liveConfigSchema = z.object({
  cloudflareAccountId: z.string().trim().max(200).optional(),
  neonProjectId: z.string().trim().max(200).optional(),
  // a non-empty token replaces the stored one; empty/omitted leaves it unchanged
  cloudflareToken: z.string().max(400).optional(),
  neonKey: z.string().max(400).optional(),
  // explicit removal of a stored token
  clearCloudflareToken: z.boolean().optional(),
  clearNeonKey: z.boolean().optional(),
});

export async function saveLiveConfig(env: Env, db: Db, userId: string, input: z.infer<typeof liveConfigSchema>) {
  const s = await readStored(db).catch(() => ({}) as Stored);
  const next: Stored = { ...s };
  if (input.cloudflareAccountId !== undefined) next.cloudflare_account_id = input.cloudflareAccountId || undefined;
  if (input.neonProjectId !== undefined) next.neon_project_id = input.neonProjectId || undefined;
  if (input.clearCloudflareToken) delete next.cloudflare_token_ct;
  if (input.clearNeonKey) delete next.neon_key_ct;
  if (input.cloudflareToken) {
    if (!env.DATA_ENCRYPTION_KEY) throw new Error('DATA_ENCRYPTION_KEY is not set on this deployment, so tokens cannot be stored securely.');
    next.cloudflare_token_ct = await encryptSecret(env.DATA_ENCRYPTION_KEY, input.cloudflareToken.trim(), PLATFORM_KEY);
  }
  if (input.neonKey) {
    if (!env.DATA_ENCRYPTION_KEY) throw new Error('DATA_ENCRYPTION_KEY is not set on this deployment, so tokens cannot be stored securely.');
    next.neon_key_ct = await encryptSecret(env.DATA_ENCRYPTION_KEY, input.neonKey.trim(), PLATFORM_KEY);
  }
  await db.platform(
    `insert into usage_live_config (id, data, updated_by, updated_at) values (1, $1, $2, now())
       on conflict (id) do update set data = excluded.data, updated_by = excluded.updated_by, updated_at = now()`,
    [JSON.stringify(next), userId],
  );
  return liveConfigStatus(env, db);
}

/** First day of the current month (UTC) and now — the fallback window when a provider gives none. */
function monthWindow() {
  const now = new Date();
  return { from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString(), to: now.toISOString() };
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

async function cloudflare(creds: LiveCreds, period: { from: string; to: string }): Promise<LiveProvider> {
  const base: LiveProvider = { vendor: 'cloudflare', label: 'Cloudflare Workers', configured: false, period };
  if (!creds.cfToken || !creds.cfAccount)
    return { ...base, note: 'Add a Cloudflare API token (Account Analytics: Read) and the account id — here in Settings, or as the CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID secrets.' };
  try {
    const query = `query($acct:String!,$from:Time!,$to:Time!){
      viewer { accounts(filter:{accountTag:$acct}) {
        workersInvocationsAdaptive(limit:10000, filter:{datetime_geq:$from, datetime_leq:$to}) {
          sum { requests errors subrequests }
        }
      } }
    }`;
    const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${creds.cfToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { acct: creds.cfAccount, from: period.from, to: period.to } }),
    });
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok) return { ...base, configured: true, error: `Cloudflare API returned ${res.status}` };
    if (body?.errors?.length) return { ...base, configured: true, error: `Cloudflare: ${String(body.errors[0]?.message ?? 'query error').slice(0, 200)}` };
    const agg = body?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
    if (!Array.isArray(agg)) return { ...base, configured: true, error: 'Cloudflare returned an unexpected response (check the token’s account scope).' };
    const sum = { request: 0, error: 0, subrequest: 0 };
    for (const r of agg as any[]) {
      sum.request += num(r?.sum?.requests);
      sum.error += num(r?.sum?.errors);
      sum.subrequest += num(r?.sum?.subrequests);
    }
    return { ...base, configured: true, usage: sum, note: 'Workers Paid is a fixed monthly fee plus usage above the included allowance; the fee is set in the price list.' };
  } catch (e) {
    return { ...base, configured: true, error: `Could not reach Cloudflare: ${(e as Error).message.slice(0, 160)}` };
  }
}

async function neon(creds: LiveCreds, period: { from: string; to: string }): Promise<LiveProvider> {
  const base: LiveProvider = { vendor: 'neon', label: 'Neon Postgres', configured: false, period };
  if (!creds.neonKey || !creds.neonProject)
    return { ...base, note: 'Add a Neon API key and the project id — here in Settings, or as the NEON_API_KEY / NEON_PROJECT_ID secrets.' };
  try {
    // the project object carries period-to-date consumption counters for the current billing period
    // (no org scoping or date range needed) — exactly the month's usage Neon bills on.
    const res = await fetch(`https://console.neon.tech/api/v2/projects/${encodeURIComponent(creds.neonProject)}`, {
      headers: { authorization: `Bearer ${creds.neonKey}`, accept: 'application/json' },
    });
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok) return { ...base, configured: true, error: `Neon API returned ${res.status}${body?.message ? `: ${String(body.message).slice(0, 160)}` : ''}` };
    const p = body?.project;
    if (!p || typeof p !== 'object') return { ...base, configured: true, error: 'Neon returned an unexpected response (check the API key and project id).' };
    const usage = {
      compute_seconds: num(p.compute_time_seconds),
      active_seconds: num(p.active_time_seconds),
      stored_bytes: num(p.synthetic_storage_size),
      written_bytes: num(p.written_data_bytes),
      transfer_bytes: num(p.data_transfer_bytes),
    };
    const from = typeof p.consumption_period_start === 'string' ? p.consumption_period_start : period.from;
    const to = typeof p.consumption_period_end === 'string' ? p.consumption_period_end : period.to;
    return { ...base, configured: true, period: { from, to }, usage, note: 'Neon bills compute hours and stored data per your plan; the plan fee is set in the price list.' };
  } catch (e) {
    return { ...base, configured: true, error: `Could not reach Neon: ${(e as Error).message.slice(0, 160)}` };
  }
}

/** Pull each provider's live figures for the current month. On-demand (the page's “Fetch live” action). */
export async function fetchLiveBilling(env: Env, db: Db): Promise<LiveBilling> {
  const period = monthWindow();
  const creds = await resolveCreds(env, db);
  const [providers, prices] = await Promise.all([Promise.all([cloudflare(creds, period), neon(creds, period)]), getPrices(db).catch(() => null)]);
  if (prices) for (const p of providers) if (p.usage && !p.error) p.cost = priceProvider(p.vendor, p.usage, prices);
  return { fetchedAt: new Date().toISOString(), providers };
}
