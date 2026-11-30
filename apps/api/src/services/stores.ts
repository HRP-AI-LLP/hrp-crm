import { abuf } from '../lib/bytes';
/**
 * App-store publishing and tracking.
 *
 * SanchalanOS is the control tower: it holds the store credentials, links a project to its store app,
 * and tracks each release's status by reading the store APIs. The actual build (AAB / IPA) and the
 * binary upload run in CI (Fastlane) on a build machine — a Cloudflare Worker can't build a mobile app
 * or hold a 150 MB bundle — and CI reports the submission back here.
 *
 * Google Play is implemented (LudoVerse is live there). App Store Connect stores its key the same way
 * and is read with the same shape; its status reader is added when the first iOS build ships.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { badRequest, notFound } from '../lib/errors';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { projectAccess } from './projects';
import type { RecordCtx } from './records';
import { requireEncryptionKey } from './ai/tenant-providers';
import { assertOrgManager } from './organisation';

const PLAY_TRACKS = ['internal', 'closed', 'open', 'production'] as const;
const APPLE_TRACKS = ['testflight', 'appstore'] as const;

export const connectSchema = z.object({
  kind: z.enum(['google_play', 'app_store']),
  label: z.string().trim().min(1).max(120),
  /** Google: the whole service-account JSON. Apple: { keyId, issuerId, privateKey (p8) } */
  secret: z.string().min(10),
  /** Google Play reports Cloud Storage bucket (e.g. pubsite_prod_1234567890), for installs/ratings/revenue. */
  reportsBucket: z.string().trim().max(200).nullish(),
});

export const updateStoreSchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  reportsBucket: z.string().trim().max(200).nullish(),
});

function parseGoogleKey(secret: string) {
  let j: Record<string, any>;
  try {
    j = JSON.parse(secret);
  } catch {
    throw badRequest('That is not a valid Google service-account JSON file');
  }
  if (j.type !== 'service_account' || !j.client_email || !j.private_key) throw badRequest('That JSON is missing client_email / private_key — download the service-account key from Google Cloud');
  return j as { client_email: string; private_key: string };
}

/* ── Google service-account OAuth (RS256 JWT → access token), done in-Worker with WebCrypto ── */

function b64url(bytes: ArrayBuffer | Uint8Array) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pemToPkcs8(pem: string) {
  const body = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  const raw = atob(body);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out.buffer;
}

async function googleToken(secret: string, scope: string) {
  const key = parseGoogleKey(secret);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(new TextEncoder().encode(JSON.stringify({ iss: key.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })));
  const signingInput = `${header}.${claim}`;
  const cryptoKey = await crypto.subtle.importKey('pkcs8', pemToPkcs8(key.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', cryptoKey, new TextEncoder().encode(signingInput));
  const jwt = `${signingInput}.${b64url(sig)}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    signal: AbortSignal.timeout(30_000),
  });
  const j = (await res.json()) as { access_token?: string; error_description?: string; error?: string };
  if (!res.ok || !j.access_token) throw badRequest(`Google rejected the service account: ${j.error_description || j.error || res.status}. Check the key and that the Play Developer API is enabled.`);
  return j.access_token;
}

/* ── connections ── */

export async function connectStore(ctx: RecordCtx, env: Env, input: z.infer<typeof connectSchema>) {
  await assertOrgManager(ctx);
  if (input.kind === 'google_play') {
    const key = parseGoogleKey(input.secret);
    await googleToken(input.secret, 'https://www.googleapis.com/auth/androidpublisher'); // validate now
    const r = await ctx.tx.one<{ id: string }>(
      `insert into store_connections (tenant_id, kind, label, secret_enc, meta, created_by) values ($1,'google_play',$2,$3,$4, app.current_user_id()) returning id`,
      [ctx.tenantId, input.label, await encryptSecret(requireEncryptionKey(env), input.secret, ctx.tenantId), JSON.stringify({ clientEmail: key.client_email, reportsBucket: input.reportsBucket?.replace(/^gs:\/\//, '').trim() || null })],
    );
    return { id: r!.id, kind: 'google_play', label: input.label, clientEmail: key.client_email };
  }
  // App Store Connect: keep the key; the status reader lands with the first iOS build
  const r = await ctx.tx.one<{ id: string }>(
    `insert into store_connections (tenant_id, kind, label, secret_enc, meta, created_by) values ($1,'app_store',$2,$3,'{}', app.current_user_id()) returning id`,
    [ctx.tenantId, input.label, await encryptSecret(requireEncryptionKey(env), input.secret, ctx.tenantId)],
  );
  return { id: r!.id, kind: 'app_store', label: input.label };
}

export async function listStores(ctx: RecordCtx) {
  const rows = await ctx.tx.query<Record<string, any>>(`select id, kind, label, meta, status, created_at from store_connections where tenant_id = $1 and status <> 'deleted' order by created_at`, [ctx.tenantId]);
  return rows.map((r) => ({ id: r.id, kind: r.kind, label: r.label, clientEmail: r.meta?.clientEmail ?? null, reportsBucket: r.meta?.reportsBucket ?? null, status: r.status }));
}

/** Change a store connection's label or its Play reports bucket, without re-uploading the key. */
export async function updateStore(ctx: RecordCtx, id: string, input: z.infer<typeof updateStoreSchema>) {
  await assertOrgManager(ctx);
  const c = await ctx.tx.one<{ meta: Record<string, any> }>(`select meta from store_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!c) throw notFound('Store connection not found');
  const meta = { ...(c.meta ?? {}) };
  if (input.reportsBucket !== undefined) meta.reportsBucket = input.reportsBucket?.replace(/^gs:\/\//, '').trim() || null;
  await ctx.tx.query(`update store_connections set label = coalesce($3, label), meta = $4 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, input.label ?? null, JSON.stringify(meta)]);
  return { ok: true };
}

export async function deleteStore(ctx: RecordCtx, id: string) {
  await assertOrgManager(ctx);
  await ctx.tx.query(`delete from store_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  await ctx.tx.query(`update projects set store_connection_id = null where tenant_id = $1 and store_connection_id = $2`, [ctx.tenantId, id]);
  return { ok: true };
}

async function connForProject(ctx: RecordCtx, env: Env, projectId: string) {
  const p = await ctx.tx.one<{ store_connection_id: string | null; store_app_id: string | null }>(`select store_connection_id, store_app_id from projects where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId]);
  if (!p?.store_connection_id || !p.store_app_id) throw badRequest('Link this project to its store app first');
  const c = await ctx.tx.one<{ kind: string; secret_enc: string; meta: Record<string, any> }>(`select kind, secret_enc, meta from store_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, p.store_connection_id]);
  if (!c) throw notFound('Store connection not found');
  return { kind: c.kind, secret: await decryptSecret(requireEncryptionKey(env), c.secret_enc, ctx.tenantId), appId: p.store_app_id, meta: c.meta ?? {} };
}

/* ── project ↔ store app ── */

export const linkSchema = z.object({
  connectionId: z.string().uuid().nullable(),
  appId: z.string().trim().max(200).nullish(),
  track: z.string().trim().max(40).nullish(),
});

export async function linkProject(ctx: RecordCtx, projectId: string, input: z.infer<typeof linkSchema>) {
  await projectAccess(ctx, projectId, 'manage');
  if (input.connectionId) {
    const c = await ctx.tx.one<{ kind: string }>(`select kind from store_connections where tenant_id = $1 and id = $2`, [ctx.tenantId, input.connectionId]);
    if (!c) throw badRequest('That store connection no longer exists');
    const tracks = c.kind === 'google_play' ? PLAY_TRACKS : APPLE_TRACKS;
    if (input.track && !(tracks as readonly string[]).includes(input.track)) throw badRequest(`Track must be one of: ${tracks.join(', ')}`);
    if (!input.appId?.trim()) throw badRequest(c.kind === 'google_play' ? 'Enter the Android package name (e.g. in.hrpai.ludoverse)' : 'Enter the iOS bundle id');
  }
  await ctx.tx.query(`update projects set store_connection_id = $3, store_app_id = $4, store_default_track = $5 where tenant_id = $1 and id = $2`, [
    ctx.tenantId, projectId, input.connectionId, input.connectionId ? input.appId!.trim() : null, input.connectionId ? input.track ?? 'production' : null,
  ]);
  return storeOf(ctx, projectId);
}

export async function storeOf(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  const p = await ctx.tx.one<Record<string, any>>(
    `select p.store_connection_id, p.store_app_id, p.store_default_track, c.kind, c.label
       from projects p left join store_connections c on c.tenant_id = p.tenant_id and c.id = p.store_connection_id
      where p.tenant_id = $1 and p.id = $2`,
    [ctx.tenantId, projectId],
  );
  return {
    connectionId: p?.store_connection_id ?? null,
    appId: p?.store_app_id ?? null,
    track: p?.store_default_track ?? null,
    kind: p?.kind ?? null,
    label: p?.label ?? null,
    tracks: p?.kind === 'app_store' ? APPLE_TRACKS : PLAY_TRACKS,
  };
}

/* ── live status from Google Play (read-only: an edit, read its tracks, abandon it) ── */

async function play(token: string, pkg: string, method: string, path: string) {
  const res = await fetch(`https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(pkg)}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw badRequest(`Google Play: ${json?.error?.message ?? res.status}${res.status === 404 ? ` — is ${pkg} the right package, and is the service account granted access in Play Console?` : ''}`);
  return json;
}

const PLAY_STATE: Record<string, string> = { inProgress: 'live', completed: 'live', halted: 'halted', draft: 'draft' };

/** The current release on each Play track for the project's app: version, rollout and review state. */
export async function playStatus(ctx: RecordCtx, env: Env, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  const { kind, secret, appId } = await connForProject(ctx, env, projectId);
  if (kind !== 'google_play') throw badRequest('This project is linked to the App Store, not Google Play');
  const token = await googleToken(secret, 'https://www.googleapis.com/auth/androidpublisher');
  const edit = (await play(token, appId, 'POST', '/edits')) as { id: string };
  try {
    const { tracks } = (await play(token, appId, 'GET', `/edits/${edit.id}/tracks`)) as { tracks?: any[] };
    return {
      app: appId,
      tracks: (tracks ?? []).map((t) => {
        const rel = (t.releases ?? [])[0] ?? {};
        return {
          track: t.track,
          versionName: rel.name ?? null,
          versionCodes: rel.versionCodes ?? [],
          status: PLAY_STATE[String(rel.status)] ?? rel.status ?? 'none',
          rolloutPercent: rel.userFraction != null ? Math.round(rel.userFraction * 100) : rel.status === 'completed' ? 100 : null,
        };
      }),
      checkedAt: new Date().toISOString(),
    };
  } finally {
    await play(token, appId, 'DELETE', `/edits/${edit.id}`).catch(() => {});
  }
}

/* ── CI reports a submission here (via the project key / MCP) so SanchalanOS tracks it ── */

export const submitSchema = z.object({
  channelId: z.string().uuid(),
  track: z.string().trim().max(40),
  version: z.string().trim().max(60).nullish(),
  versionCode: z.string().trim().max(40).nullish(),
  status: z.enum(['uploaded', 'in_review', 'approved', 'rejected', 'live', 'halted']).default('in_review'),
});

export async function recordSubmission(ctx: RecordCtx, projectId: string, input: z.infer<typeof submitSchema>) {
  await projectAccess(ctx, projectId, 'member');
  const r = await ctx.tx.one<{ id: string }>(
    `update project_release_channels set store_track = $4, store_version = $5, store_version_code = $6, store_status = $7, store_checked_at = now(),
            status = case when $7 in ('live','approved') then 'done' else 'in_progress' end, done_at = case when $7 in ('live','approved') then now() else done_at end, updated_at = now()
      where tenant_id = $1 and project_id = $2 and id = $3 returning id`,
    [ctx.tenantId, projectId, input.channelId, input.track, input.version ?? null, input.versionCode ?? null, input.status],
  );
  if (!r) throw notFound('Release channel not found');
  return { ok: true, channelId: input.channelId, status: input.status };
}

/* ── Android vitals via the Google Play Developer Reporting API (read with the service account) ── */

const REPORTING = 'https://playdeveloperreporting.googleapis.com/v1beta1';
const VITALS_SCOPE = 'https://www.googleapis.com/auth/playdeveloperreporting';

async function reportingQuery(token: string, pkg: string, metricSet: string, body: unknown) {
  const res = await fetch(`${REPORTING}/apps/${encodeURIComponent(pkg)}/${metricSet}:query`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    const msg = json?.error?.message ?? res.status;
    if (res.status === 403 || res.status === 404)
      throw badRequest(`Play vitals: ${msg} — enable the "Google Play Developer Reporting API" in Google Cloud for this service account, and grant it access to the app in Play Console.`);
    throw badRequest(`Play vitals: ${msg}`);
  }
  return json as { rows?: any[] };
}

function ymd(d: Date) {
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), timeZone: { id: 'America/Los_Angeles' } };
}

/** Pulls one metric's daily timeline out of a reporting response → { series:[{date,value}], latest }. */
function series(rows: any[], metric: string) {
  const pts = (rows ?? [])
    .map((r) => {
      const t = r.startTime ?? {};
      if (!t.year) return null;
      const date = `${t.year}-${String(t.month).padStart(2, '0')}-${String(t.day).padStart(2, '0')}`;
      const m = (r.metrics ?? []).find((x: any) => x.metric === metric);
      const value = m?.decimalValue?.value != null ? Number(m.decimalValue.value) : null;
      return value == null || Number.isNaN(value) ? null : { date, value };
    })
    .filter((p): p is { date: string; value: number } => !!p);
  return { series: pts, latest: pts.length ? pts[pts.length - 1]!.value : null };
}

/**
 * Android vitals for the project's Play app over the last `days` days: user-perceived crash rate,
 * ANR rate, and the count of distinct users seen — each as a daily timeline plus its latest value.
 * Rates are fractions (0..1). The Reporting API must be enabled and the service account granted.
 */
export async function playVitals(ctx: RecordCtx, env: Env, projectId: string, days = 28) {
  await projectAccess(ctx, projectId, 'view');
  const { kind, secret, appId } = await connForProject(ctx, env, projectId);
  if (kind !== 'google_play') throw badRequest('This project is linked to the App Store, not Google Play');
  const token = await googleToken(secret, VITALS_SCOPE);
  const end = new Date(Date.now() - 86_400_000); // yesterday — today's data is still partial
  const start = new Date(end.getTime() - (Math.max(1, Math.min(90, days)) - 1) * 86_400_000);
  const timelineSpec = { aggregationPeriod: 'DAILY', startTime: ymd(start), endTime: ymd(end) };
  const soft = (p: Promise<{ rows?: any[] }>) => p.catch(() => ({ rows: [] as any[] }));
  // crashRate is the primary signal; if the whole Reporting API is not set up it throws the helpful
  // 403/404 message. The rest are soft: a metric set the app has no data for just shows no timeline.
  const [crash, anr, rendering, wakeups] = await Promise.all([
    reportingQuery(token, appId, 'crashRateMetricSet', { timelineSpec, metrics: ['userPerceivedCrashRate', 'distinctUsers'], dimensions: [] }),
    soft(reportingQuery(token, appId, 'anrRateMetricSet', { timelineSpec, metrics: ['userPerceivedAnrRate'], dimensions: [] })),
    soft(reportingQuery(token, appId, 'slowRenderingRateMetricSet', { timelineSpec, metrics: ['slowRenderingRate20Fps'], dimensions: [] })),
    soft(reportingQuery(token, appId, 'excessiveWakeupRateMetricSet', { timelineSpec, metrics: ['excessiveWakeupRate'], dimensions: [] })),
  ]);
  return {
    app: appId,
    days,
    crashRate: series(crash.rows ?? [], 'userPerceivedCrashRate'),
    anrRate: series(anr.rows ?? [], 'userPerceivedAnrRate'),
    slowRenderingRate: series(rendering.rows ?? [], 'slowRenderingRate20Fps'),
    excessiveWakeupRate: series(wakeups.rows ?? [], 'excessiveWakeupRate'),
    activeUsers: series(crash.rows ?? [], 'distinctUsers'),
    checkedAt: new Date().toISOString(),
  };
}

/* ── Play reports (installs, ratings, revenue) from the Cloud Storage reports bucket ── */

const GCS_SCOPE = 'https://www.googleapis.com/auth/devstorage.read_only';
const GCS = 'https://storage.googleapis.com/storage/v1/b';

/** Download one object from the reports bucket. Returns null on 404 (a month with no file yet). */
async function gcsGet(token: string, bucket: string, object: string): Promise<Uint8Array | null> {
  const res = await fetch(`${GCS}/${encodeURIComponent(bucket)}/o/${encodeURIComponent(object)}?alt=media`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg: string = String(res.status);
    try {
      msg = JSON.parse(body)?.error?.message ?? msg;
    } catch {
      /* not JSON */
    }
    if (res.status === 403)
      throw badRequest(`Play reports: ${msg} — grant the service account “Storage Object Viewer” on the reports bucket gs://${bucket} (Play Console → Download reports shows the bucket name).`);
    throw badRequest(`Play reports: ${msg}`);
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** List object names under a prefix in the reports bucket (one page is plenty for monthly files). */
async function gcsList(token: string, bucket: string, prefix: string): Promise<string[]> {
  const res = await fetch(`${GCS}/${encodeURIComponent(bucket)}/o?prefix=${encodeURIComponent(prefix)}&maxResults=100`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) return [];
  const j = (await res.json().catch(() => ({}))) as { items?: { name: string }[] };
  return (j.items ?? []).map((i) => i.name);
}

/** Play statistics CSVs are UTF-16LE with a BOM; earnings CSVs are UTF-8. Detect and decode. */
function decodeCsv(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf-8').decode(bytes).replace(/^﻿/, '');
}

/** Minimal CSV parse (quoted fields, commas, CRLF) → array of row objects keyed by the header. */
function parseCsvRows(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (ch === '\r') { /* ignore */ }
    else field += ch;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  const nonEmpty = rows.filter((r) => r.some((c) => c.trim() !== ''));
  if (nonEmpty.length < 2) return [];
  const header = nonEmpty[0]!.map((h) => h.trim());
  return nonEmpty.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
}

/** Inflate the first entry of a ZIP (stored or raw-deflate), for the earnings reports. Best-effort. */
async function unzipFirst(bytes: Uint8Array): Promise<Uint8Array | null> {
  try {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, true) !== 0x04034b50) return null; // local file header "PK\x03\x04"
    const method = dv.getUint16(8, true);
    const flags = dv.getUint16(6, true);
    const compSize = dv.getUint32(18, true);
    const nameLen = dv.getUint16(26, true);
    const extraLen = dv.getUint16(28, true);
    const start = 30 + nameLen + extraLen;
    if (flags & 0x08 || compSize === 0) return null; // data-descriptor form: size not in the header
    const comp = bytes.subarray(start, start + compSize);
    if (method === 0) return comp; // stored
    if (method !== 8) return null; // only deflate
    const stream = new Blob([abuf(comp)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

function months(n: number): string[] {
  const out: string[] = [];
  const d = new Date();
  for (let i = 0; i < Math.max(1, Math.min(24, n)); i++) {
    out.push(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
    d.setUTCMonth(d.getUTCMonth() - 1);
  }
  return out.reverse();
}

const numAt = (r: Record<string, string>, ...keys: string[]) => {
  for (const k of keys) {
    const hit = Object.keys(r).find((h) => h.toLowerCase() === k.toLowerCase());
    if (hit && r[hit] !== '' && r[hit] != null) {
      const v = Number(String(r[hit]).replace(/,/g, ''));
      if (!Number.isNaN(v)) return v;
    }
  }
  return null;
};

/**
 * Installs, ratings and estimated revenue for the project's Play app, read from the reports bucket.
 * Needs the bucket name on the store connection and the service account granted read on it. Each
 * source is independent: a missing or unreadable file shows no data for that metric, not an error.
 */
export async function playReports(ctx: RecordCtx, env: Env, projectId: string, monthCount = 6) {
  await projectAccess(ctx, projectId, 'view');
  const { kind, secret, appId, meta } = await connForProject(ctx, env, projectId);
  if (kind !== 'google_play') throw badRequest('This project is linked to the App Store, not Google Play');
  const bucket = (meta.reportsBucket as string | null)?.trim();
  if (!bucket)
    throw badRequest('Add the Play reports bucket to this store connection first (Settings → App stores). Play Console → Download reports shows it, like pubsite_prod_1234567890.');
  const token = await googleToken(secret, GCS_SCOPE);
  const mths = months(monthCount);

  // installs + ratings: one UTF-16 CSV per month, concatenated into daily timelines
  const installRows: Record<string, string>[] = [];
  const ratingRows: Record<string, string>[] = [];
  await Promise.all(
    mths.map(async (m) => {
      const inst = await gcsGet(token, bucket, `stats/installs/installs_${appId}_${m}_overview.csv`).catch(() => null);
      if (inst) installRows.push(...parseCsvRows(decodeCsv(inst)));
      const rat = await gcsGet(token, bucket, `stats/ratings/ratings_${appId}_${m}_overview.csv`).catch(() => null);
      if (rat) ratingRows.push(...parseCsvRows(decodeCsv(rat)));
    }),
  );
  const daily = (rows: Record<string, string>[], ...keys: string[]) => {
    const pts = rows
      .map((r) => ({ date: r.Date ?? r.date ?? '', value: numAt(r, ...keys) }))
      .filter((p): p is { date: string; value: number } => !!p.date && p.value != null)
      .sort((a, b) => a.date.localeCompare(b.date));
    return { series: pts, latest: pts.length ? pts[pts.length - 1]!.value : null };
  };

  // revenue: estimated sales from the earnings reports (zipped UTF-8 CSV), summed per month, best-effort
  const revenue: { month: string; amount: number; currency: string }[] = [];
  try {
    for (const m of mths) {
      const names = await gcsList(token, bucket, `earnings/earnings_${m}`);
      let amount = 0;
      let currency = '';
      for (const name of names) {
        const zip = await gcsGet(token, bucket, name).catch(() => null);
        const csv = zip && (await unzipFirst(zip));
        if (!csv) continue;
        for (const row of parseCsvRows(decodeCsv(csv))) {
          const amt = numAt(row, 'Amount (Merchant Currency)', 'Amount (Buyer Currency)');
          if (amt != null) {
            amount += amt;
            currency ||= row['Merchant Currency'] ?? row['Buyer Currency'] ?? '';
          }
        }
      }
      if (currency || amount) revenue.push({ month: m, amount: Math.round(amount * 100) / 100, currency: currency || 'INR' });
    }
  } catch {
    /* earnings are optional and format varies; never fail the whole report for them */
  }

  return {
    app: appId,
    bucket,
    months: mths,
    installs: daily(installRows, 'Daily User Installs', 'Daily Device Installs'),
    uninstalls: daily(installRows, 'Daily User Uninstalls', 'Daily Device Uninstalls'),
    activeDevices: daily(installRows, 'Active Device Installs'),
    totalInstalls: daily(installRows, 'Total User Installs'),
    rating: daily(ratingRows, 'Daily Average Rating'),
    totalRating: daily(ratingRows, 'Total Average Rating'),
    revenue,
    checkedAt: new Date().toISOString(),
  };
}

export { PLAY_TRACKS, APPLE_TRACKS };
