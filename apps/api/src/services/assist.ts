/**
 * The unified learning layer ("Assist").
 *
 * A progressive, workspace-wide memory of what people actually do, used to suggest the next best
 * action, record or value in any module. It learns from two places:
 *   1. the audit trail — every create / update / delete on every object is already recorded, so a
 *      daily roll-up turns that into "in this object, this field is usually this value" and "after
 *      you create an A you usually create a B", per person and for the whole workspace;
 *   2. explicit signals the UI sends — a suggestion accepted or dismissed, a record opened, a report
 *      run — which refine and suppress suggestions.
 *
 * It is memory-and-frequency, not a trained model: every signal nudges a weight, newer signals count
 * for more, and suggestions are always just suggestions the person can take or dismiss. Nothing here
 * stores secrets (the audit trail redacts them) and only short categorical values are kept, never free
 * text, amounts or PII.
 */
import { z } from 'zod';
import type { Env } from '../env';
import type { Db, Tx } from '../lib/db';
import type { RecordCtx } from './records';

/** user_id sentinel for workspace-wide patterns (everyone). */
const WORKSPACE = '00000000-0000-0000-0000-000000000000';
const BATCH = 50_000; // audit rows rolled up per workspace per run
const SEQ_GAP_MIN = 30; // two creates this close by one person count as "A then B"
const FRESH = `interval '400 days'`;

/* ───────────────────────── what is worth learning ───────────────────────── */

const SYSTEM_FIELDS = new Set([
  'id', 'tenant_id', 'created_at', 'updated_at', 'created_by', 'updated_by', 'version', 'deleted_at', 'deleted_by',
  'request_id', 'search', 'search_vector', 'tsv', 'embedding', 'number', 'code', 'slug', 'external_id', 'external_ref',
  'ip', 'user_agent', 'sentiment', 'owner_id_prev',
]);

/** Fields whose values are system noise, free text, money or PII — never useful as a repeated suggestion. */
function skipField(f: string): boolean {
  return (
    SYSTEM_FIELDS.has(f) ||
    f.startsWith('ai_') ||
    f.endsWith('_at') ||
    f.endsWith('_ts') ||
    f.endsWith('_hash') ||
    /secret|password|token|otp|cipher|signature|pfx|private/i.test(f) ||
    /(^|_)(name|title|description|notes?|subject|body|content|message|address|email|phone|mobile|remarks?|comment|summary|reason|html|url|link|slug|label)(_|$)/i.test(f) ||
    /(^|_)(amount|total|price|qty|quantity|rate|balance|cost|value|discount|subtotal|grand|paid|due|net|gross|tax)(_|$)/i.test(f)
  );
}

/** A short, categorical representation of a value, or null if it is not worth remembering. */
function asCategory(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) < 1000 ? String(v) : null; // small ints (term days, counts), not amounts/ids
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s || s.length > 48 || s.includes('\n')) return null;
    return s;
  }
  return null; // arrays / objects
}

/** The chosen value per field from one audit row (snapshot for create, new side of the diff for update). */
function chosenValues(action: string, changes: Record<string, unknown> | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!changes) return out;
  for (const [f, raw] of Object.entries(changes)) {
    if (skipField(f)) continue;
    const v = action === 'update' && Array.isArray(raw) ? raw[1] : raw;
    const cat = asCategory(v);
    if (cat !== null) out.set(f, cat);
  }
  return out;
}

/* ───────────────────────── the progressive roll-up ───────────────────────── */

type Inc = { kind: 'field' | 'next'; object: string; field: string; value: string; w: number; at: string };

/** Fold the audit trail since the last run into the learned patterns, per workspace. Incremental. */
export async function assistLearnSweep(env: Env, db: Db) {
  const tenants = await db.platform<{ tenant_id: string }>(`select t as tenant_id from app.list_active_tenant_ids() t`);
  for (const t of tenants) {
    await db
      .tx({ tenantId: t.tenant_id }, (tx) => rollUp(tx, t.tenant_id))
      .catch((e) => console.error(JSON.stringify({ level: 'error', job: 'assist-learn', tenant: t.tenant_id, msg: (e as Error).message })));
  }
}

type AuditRow = { actor_id: string | null; action: string; object_key: string | null; changes: Record<string, unknown> | null; created_at: string };

async function rollUp(tx: Tx, tenantId: string) {
  const state = await tx.one<{ last_audit_at: string | null }>(`select last_audit_at from assist_sweep_state where tenant_id = $1`, [tenantId]);
  const since = state?.last_audit_at ?? '2000-01-01';
  const rows = await tx.query<AuditRow>(
    `select actor_id, action, object_key, changes, created_at from audit_logs
       where tenant_id = $1 and created_at > $2 and object_key is not null and action in ('create','update')
       order by created_at asc limit $3`,
    [tenantId, since, BATCH],
  );
  await absorb(tx, tenantId, rows);
  const lastAt = rows.length ? rows[rows.length - 1]!.created_at : null;
  await tx.query(
    `insert into assist_sweep_state (tenant_id, last_audit_at, last_run_at) values ($1,$2, now())
       on conflict (tenant_id) do update set last_audit_at = coalesce(excluded.last_audit_at, assist_sweep_state.last_audit_at), last_run_at = now()`,
    [tenantId, lastAt],
  );
}

/**
 * Rebuild this workspace's suggestions now, from the recent audit history, instead of waiting for the
 * nightly roll-up. Deterministic: it clears the learned patterns and rebuilds them from the window, then
 * leaves the cursor at the newest row so the nightly sweep carries on from there.
 */
export async function rebuildNow(ctx: RecordCtx) {
  const rows = await ctx.tx.query<AuditRow>(
    `select actor_id, action, object_key, changes, created_at from audit_logs
       where tenant_id = $1 and created_at > now() - interval '180 days' and object_key is not null and action in ('create','update')
       order by created_at asc limit 80000`,
    [ctx.tenantId],
  );
  await ctx.tx.query(`delete from assist_patterns where tenant_id = $1`, [ctx.tenantId]);
  await absorb(ctx.tx, ctx.tenantId, rows);
  const lastAt = rows.length ? rows[rows.length - 1]!.created_at : null;
  await ctx.tx.query(
    `insert into assist_sweep_state (tenant_id, last_audit_at, last_run_at) values ($1,$2, now())
       on conflict (tenant_id) do update set last_audit_at = greatest(assist_sweep_state.last_audit_at, excluded.last_audit_at), last_run_at = now()`,
    [ctx.tenantId, lastAt],
  );
  const total = await ctx.tx.one<{ n: string }>(`select count(*)::text n from assist_patterns where tenant_id = $1`, [ctx.tenantId]);
  return { events: rows.length, patterns: Number(total?.n ?? 0) };
}

/** Fold a batch of audit rows into the learned patterns (usual field values + next-action sequences). */
async function absorb(tx: Tx, tenantId: string, rows: AuditRow[]) {
  if (!rows.length) return;
  // accumulate increments in memory, then upsert once per distinct pattern (per person and workspace)
  const incs = new Map<string, Inc & { users: Set<string> }>();
  const bump = (kind: 'field' | 'next', object: string, field: string, value: string, at: string, user: string | null) => {
    const key = `${kind}\u0001${object}\u0001${field}\u0001${value}`;
    let e = incs.get(key);
    if (!e) incs.set(key, (e = { kind, object, field, value, w: 0, at, users: new Set() }));
    e.w += 1;
    if (at > e.at) e.at = at;
    e.users.add(user ?? WORKSPACE);
    e.users.add(WORKSPACE);
  };

  // 1. field → usual value
  for (const r of rows) {
    const obj = r.object_key!;
    for (const [field, value] of chosenValues(r.action, r.changes)) bump('field', obj, field, value, r.created_at, r.actor_id);
  }

  // 2. after creating an A, the person creates a B (consecutive creates, same person, within the gap)
  const creates = rows.filter((r) => r.action === 'create' && r.actor_id);
  const byUser = new Map<string, typeof creates>();
  for (const r of creates) {
    const a = byUser.get(r.actor_id!) ?? [];
    a.push(r);
    byUser.set(r.actor_id!, a);
  }
  for (const [user, list] of byUser) {
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1]!;
      const b = list[i]!;
      if (a.object_key === b.object_key) continue;
      if (new Date(b.created_at).getTime() - new Date(a.created_at).getTime() > SEQ_GAP_MIN * 60_000) continue;
      bump('next', a.object_key!, '', b.object_key!, b.created_at, user);
    }
  }

  // upsert — one row per (scope, pattern); weight and hits accumulate, last_seen moves forward
  for (const e of incs.values()) {
    for (const uid of e.users) {
      await tx.query(
        `insert into assist_patterns (tenant_id, user_id, kind, object_key, context, field, value, weight, hits, last_seen)
           values ($1,$2,$3,$4,'',$5,$6,$7,$7,$8)
         on conflict (tenant_id, user_id, kind, object_key, context, field, value)
           do update set weight = assist_patterns.weight + excluded.weight, hits = assist_patterns.hits + excluded.hits, last_seen = greatest(assist_patterns.last_seen, excluded.last_seen), updated_at = now()`,
        [tenantId, uid, e.kind, e.object, e.field, e.value, e.w, e.at],
      );
    }
  }

  // keep the memory bounded: at most 40 values per (scope, object, field); drop the faintest
  await tx.query(
    `delete from assist_patterns p using (
        select tenant_id, user_id, kind, object_key, field, value,
               row_number() over (partition by tenant_id, user_id, kind, object_key, field order by weight desc, last_seen desc) rn
          from assist_patterns where tenant_id = $1 and kind = 'field'
      ) r
      where p.tenant_id = r.tenant_id and p.user_id = r.user_id and p.kind = r.kind and p.object_key = r.object_key
        and p.field = r.field and p.value = r.value and r.rn > 40`,
    [tenantId],
  );
}

/* ───────────────────────── suggestions ───────────────────────── */

export interface FieldSuggestion {
  field: string;
  value: string;
  confidence: number; // 0..1 share of the time this value is chosen
  hits: number;
  basis: 'you' | 'team';
}

/** The values a person usually picks for this object's fields, best per field. For prefilling a new record. */
export async function suggestFields(ctx: RecordCtx, object: string): Promise<FieldSuggestion[]> {
  const rows = await ctx.tx.query<{ field: string; value: string; weight: number; hits: number; user_id: string }>(
    `select field, value, weight, hits, user_id from assist_patterns
       where tenant_id = $1 and kind = 'field' and object_key = $2 and context = '' and (user_id = $3 or user_id = $4) and last_seen > now() - ${FRESH}`,
    [ctx.tenantId, object, ctx.principal.user.id, WORKSPACE],
  );
  const byField = new Map<string, { you: typeof rows; team: typeof rows }>();
  for (const r of rows) {
    const g = byField.get(r.field) ?? { you: [], team: [] };
    (r.user_id === WORKSPACE ? g.team : g.you).push(r);
    byField.set(r.field, g);
  }
  const out: FieldSuggestion[] = [];
  for (const [field, g] of byField) {
    const pick = (list: typeof rows, minHits: number, minShare: number, basis: 'you' | 'team'): FieldSuggestion | null => {
      if (!list.length) return null;
      const total = list.reduce((s, r) => s + Number(r.weight), 0);
      const top = list.reduce((a, b) => (Number(a.weight) >= Number(b.weight) ? a : b));
      const share = total > 0 ? Number(top.weight) / total : 0;
      const hits = list.reduce((s, r) => s + Number(r.hits), 0);
      if (hits < minHits || share < minShare) return null;
      return { field, value: top.value, confidence: Math.round(share * 100) / 100, hits, basis };
    };
    const s = pick(g.you, 3, 0.34, 'you') ?? pick(g.team, 5, 0.4, 'team');
    if (s) out.push(s);
  }
  return out.sort((a, b) => b.confidence - a.confidence).slice(0, 8);
}

export interface NextSuggestion {
  object: string; // the object the person usually creates next
  confidence: number;
  hits: number;
}

/** What a person usually does next from this kind of record — the top "create a …" follow-ups. */
export async function suggestNext(ctx: RecordCtx, object: string): Promise<NextSuggestion[]> {
  const rows = await ctx.tx.query<{ value: string; weight: number; hits: number; user_id: string }>(
    `select value, weight, hits, user_id from assist_patterns
       where tenant_id = $1 and kind = 'next' and object_key = $2 and (user_id = $3 or user_id = $4) and last_seen > now() - ${FRESH}`,
    [ctx.tenantId, object, ctx.principal.user.id, WORKSPACE],
  );
  const dismissed = new Set(
    (await ctx.tx.query<{ sig: string }>(`select sig from assist_events where tenant_id = $1 and user_id = $2 and kind = 'dismiss' and sig is not null`, [ctx.tenantId, ctx.principal.user.id])).map((r) => r.sig),
  );
  const merged = new Map<string, { weight: number; hits: number }>();
  for (const r of rows) {
    // a person's own habit counts double against the workspace default
    const factor = r.user_id === WORKSPACE ? 1 : 2;
    const m = merged.get(r.value) ?? { weight: 0, hits: 0 };
    m.weight += Number(r.weight) * factor;
    m.hits += Number(r.hits);
    merged.set(r.value, m);
  }
  const total = [...merged.values()].reduce((s, m) => s + m.weight, 0) || 1;
  return [...merged.entries()]
    .filter(([next]) => !dismissed.has(`next:${object}:${next}`))
    .map(([next, m]) => ({ object: next, confidence: Math.round((m.weight / total) * 100) / 100, hits: m.hits }))
    .filter((s) => s.hits >= 2)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 3);
}

/* ───────────────────────── signals from the UI ───────────────────────── */

export const signalSchema = z.object({
  kind: z.enum(['accept', 'dismiss', 'open', 'run', 'action']),
  object: z.string().max(80).optional(),
  recordId: z.string().uuid().optional(),
  action: z.string().max(80).optional(),
  sig: z.string().max(200).optional(),
  // for 'accept' of a field suggestion we reinforce immediately so learning feels responsive
  field: z.string().max(80).optional(),
  value: z.string().max(48).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
});

export async function recordSignal(ctx: RecordCtx, input: z.infer<typeof signalSchema>) {
  await ctx.tx.query(
    `insert into assist_events (tenant_id, user_id, kind, object_key, record_id, action, sig, context) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [ctx.tenantId, ctx.principal.user.id, input.kind, input.object ?? null, input.recordId ?? null, input.action ?? null, input.sig ?? null, input.context ? JSON.stringify(input.context) : null],
  );
  // taking a suggested value is itself a strong signal — reinforce it now, for the person and the workspace
  if (input.kind === 'accept' && input.object && input.field && input.value && !skipField(input.field)) {
    for (const uid of [ctx.principal.user.id, WORKSPACE]) {
      await ctx.tx.query(
        `insert into assist_patterns (tenant_id, user_id, kind, object_key, context, field, value, weight, hits, last_seen)
           values ($1,$2,'field',$3,'',$4,$5,2,1, now())
         on conflict (tenant_id, user_id, kind, object_key, context, field, value)
           do update set weight = assist_patterns.weight + 2, hits = assist_patterns.hits + 1, last_seen = now(), updated_at = now()`,
        [ctx.tenantId, uid, input.object, input.field, input.value],
      );
    }
  }
  return { ok: true };
}

/* ───────────────────────── per-person opt-out ───────────────────────── */

export async function getAssistPrefs(ctx: RecordCtx) {
  const r = await ctx.tx.one<{ enabled: boolean }>(`select enabled from assist_prefs where tenant_id = $1 and user_id = $2`, [ctx.tenantId, ctx.principal.user.id]);
  return { enabled: r?.enabled ?? true };
}

export async function setAssistPrefs(ctx: RecordCtx, enabled: boolean) {
  await ctx.tx.query(
    `insert into assist_prefs (tenant_id, user_id, enabled, updated_at) values ($1,$2,$3, now())
       on conflict (tenant_id, user_id) do update set enabled = excluded.enabled, updated_at = now()`,
    [ctx.tenantId, ctx.principal.user.id, enabled],
  );
  return { enabled };
}
