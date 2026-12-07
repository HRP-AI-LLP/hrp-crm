/**
 * Live billing: the ACTUAL usage the providers report, pulled from their own APIs, to sit next to the
 * estimate on Settings → Usage & costs. This answers "why don't I see the real Cloudflare / Neon
 * numbers?" — the platform meters its own calls, but the authoritative figures live at the providers.
 *
 * Strictly read-only and credential-gated:
 *  · Cloudflare — a token with *Account Analytics: Read* (CF_BILLING_API_TOKEN) + CF_ACCOUNT_ID: the
 *    account's Workers requests/errors/subrequests for the current billing month, via the GraphQL
 *    Analytics API.
 *  · Neon — an API key (NEON_API_KEY) + NEON_PROJECT_ID: the project's compute time, active time and
 *    stored bytes for the month, via the Consumption API.
 *
 * Every provider call is wrapped so a missing token, a network error or an unexpected response shape
 * degrades to a note/error on that one provider and never throws into the page. When no token is set
 * the provider reports `configured: false` with a short note on what to add — the page then simply
 * shows the estimate, exactly as before. No amounts are invented: we surface the provider's own
 * reported units; the rupee value, where shown, is those units priced with the editable price list.
 */
import type { Env } from '../env';

export type LiveProvider = {
  vendor: 'cloudflare' | 'neon';
  label: string;
  configured: boolean;
  period: { from: string; to: string };
  /** provider-reported units for the period (e.g. requests, compute_seconds, stored_bytes) */
  usage?: Record<string, number>;
  /** a short human note: what to add to enable it, or a caveat about the figures */
  note?: string;
  /** set when the provider call failed; the message is safe to show (no secrets) */
  error?: string;
};
export type LiveBilling = { fetchedAt: string; providers: LiveProvider[] };

/** First day of the current month (UTC) and now, as ISO strings — the current billing window. */
function monthWindow() {
  const now = new Date();
  const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
  return { from, to: now.toISOString() };
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

async function cloudflare(env: Env, period: { from: string; to: string }): Promise<LiveProvider> {
  const base: LiveProvider = { vendor: 'cloudflare', label: 'Cloudflare Workers', configured: false, period };
  const token = env.CF_BILLING_API_TOKEN;
  const account = env.CF_ACCOUNT_ID;
  if (!token || !account)
    return { ...base, note: 'Add a Cloudflare API token with “Account Analytics: Read” as CF_BILLING_API_TOKEN (and set CF_ACCOUNT_ID) to pull the account’s actual Workers usage.' };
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
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query, variables: { acct: account, from: period.from, to: period.to } }),
    });
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok) return { ...base, configured: true, error: `Cloudflare API returned ${res.status}` };
    if (body?.errors?.length) return { ...base, configured: true, error: `Cloudflare: ${String(body.errors[0]?.message ?? 'query error').slice(0, 200)}` };
    const agg = body?.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive;
    if (!Array.isArray(agg)) return { ...base, configured: true, error: 'Cloudflare returned an unexpected response (no Workers analytics for this token/account).' };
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

async function neon(env: Env, period: { from: string; to: string }): Promise<LiveProvider> {
  const base: LiveProvider = { vendor: 'neon', label: 'Neon Postgres', configured: false, period };
  const key = env.NEON_API_KEY;
  const project = env.NEON_PROJECT_ID;
  if (!key || !project)
    return { ...base, note: 'Add a Neon API key as NEON_API_KEY (and set NEON_PROJECT_ID) to pull the project’s actual compute and storage for the month.' };
  try {
    const url = new URL('https://console.neon.tech/api/v2/consumption_history/projects');
    url.searchParams.set('project_ids', project);
    url.searchParams.set('from', period.from);
    url.searchParams.set('to', period.to);
    url.searchParams.set('granularity', 'monthly');
    const res = await fetch(url, { headers: { authorization: `Bearer ${key}`, accept: 'application/json' } });
    const body = (await res.json().catch(() => null)) as any;
    if (!res.ok) return { ...base, configured: true, error: `Neon API returned ${res.status}` };
    const periods = body?.projects?.[0]?.periods;
    const rows: any[] = Array.isArray(periods) ? periods.flatMap((p: any) => (Array.isArray(p?.consumption) ? p.consumption : [])) : [];
    if (!rows.length) return { ...base, configured: true, usage: {}, note: 'Neon reported no consumption for this period yet.' };
    const sum = { compute_seconds: 0, active_seconds: 0, written_bytes: 0, transfer_bytes: 0, stored_bytes: 0 };
    for (const r of rows) {
      sum.compute_seconds += num(r?.compute_time_seconds);
      sum.active_seconds += num(r?.active_time_seconds);
      sum.written_bytes += num(r?.written_data_bytes);
      sum.transfer_bytes += num(r?.data_transfer_bytes);
      sum.stored_bytes = Math.max(sum.stored_bytes, num(r?.synthetic_storage_size_bytes));
    }
    return { ...base, configured: true, usage: sum, note: 'Neon bills compute hours and stored data per your plan; the plan fee is set in the price list.' };
  } catch (e) {
    return { ...base, configured: true, error: `Could not reach Neon: ${(e as Error).message.slice(0, 160)}` };
  }
}

/** Pull each provider's live figures for the current month. On-demand (the page's “Fetch live” action). */
export async function fetchLiveBilling(env: Env): Promise<LiveBilling> {
  const period = monthWindow();
  const providers = await Promise.all([cloudflare(env, period), neon(env, period)]);
  return { fetchedAt: new Date().toISOString(), providers };
}
