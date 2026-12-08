/**
 * The project requirements register — one deduplicated, traceable list of what the project must do,
 * accumulated from the calls (and later documents) that raised each requirement. It is the source of
 * truth the AI-delivery agents build from, and the audit trail from a client's words to the work.
 *
 * Dedup is by a normalised form of the requirement text (unique per project): the same requirement
 * raised on a second call doesn't create a duplicate — it bumps seen_count, records the call, confirms
 * the requirement, and raises its priority if the later mention was firmer. Everything here is tenant-
 * scoped through RLS; the AI-facing readers take a plain Tx, the API readers take a RecordCtx and check
 * project access.
 */
import type { Tx } from '../lib/db';
import type { RecordCtx } from './records';
import { projectAccess } from './projects';

const PRIORITY_RANK: Record<string, number> = { must: 3, should: 2, could: 1 };

/** Normalised form for dedup: lowercase, strip punctuation, collapse whitespace, trim filler. */
export function normReq(text: string): string {
  return text
    .toLowerCase()
    .replace(/^(the system|it|we|the app|the product|there)\s+(should|shall|must|will|needs to|has to|can)\s+/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 400);
}

type ReqIn = { text: string; priority: 'must' | 'should' | 'could'; area?: string | null; quote?: string | null };

async function nextRef(tx: Tx, tenantId: string, projectId: string): Promise<string> {
  const r = await tx.one<{ n: number }>(
    `select coalesce(max(substring(ref from 'REQ-([0-9]+)')::int), 0) + 1 as n from project_requirements where tenant_id = $1 and project_id = $2`,
    [tenantId, projectId],
  );
  return `REQ-${r?.n ?? 1}`;
}

/**
 * Merge a call's extracted requirements into the register. Returns how many were new vs. confirmed
 * (seen again). Safe to call repeatedly for the same call — re-analysis just re-confirms.
 */
export async function upsertRequirementsFromCall(
  tx: Tx,
  tenantId: string,
  projectId: string,
  eventId: string | null,
  reqs: ReqIn[],
): Promise<{ added: number; confirmed: number }> {
  let added = 0;
  let confirmed = 0;
  for (const r of reqs) {
    const text = (r.text ?? '').trim();
    const norm = normReq(text);
    if (!norm || text.length < 4) continue;
    const priority = PRIORITY_RANK[r.priority] ? r.priority : 'should';
    const upd = await tx.one<{ id: string }>(
      `update project_requirements
          set seen_count = seen_count + 1,
              seen_event_ids = case when $4::uuid is null or $4::uuid = any(seen_event_ids) then seen_event_ids else array_append(seen_event_ids, $4::uuid) end,
              last_seen_at = now(),
              status = case when status = 'open' then 'confirmed' else status end,
              priority = case
                when $5 = 'must' then 'must'
                when $5 = 'should' and priority = 'could' then 'should'
                else priority end,
              area = coalesce(area, $6)
        where tenant_id = $1 and project_id = $2 and norm = $3
        returning id`,
      [tenantId, projectId, norm, eventId, priority, r.area ?? null],
    );
    if (upd) {
      confirmed++;
      continue;
    }
    const ref = await nextRef(tx, tenantId, projectId);
    await tx.query(
      `insert into project_requirements (tenant_id, project_id, ref, text, area, priority, status, source_kind, source_event_id, source_quote, norm, seen_event_ids)
       values ($1, $2, $3, $4, $5, $6, 'open', 'call', $7, $8, $9, $10)
       on conflict (tenant_id, project_id, norm) do nothing`,
      [tenantId, projectId, ref, text.slice(0, 4000), r.area ?? null, priority, eventId, r.quote ?? null, norm, eventId ? [eventId] : []],
    );
    added++;
  }
  return { added, confirmed };
}

/** The register as the authoritative requirement list for the AI-delivery agents (source of truth). */
export async function requirementsForAi(tx: Tx, tenantId: string, projectId: string, budget = 8000): Promise<string> {
  const rows = await tx.query<{ ref: string | null; text: string; area: string | null; priority: string; status: string; seen_count: number }>(
    `select ref, text, area, priority, status, seen_count from project_requirements
      where tenant_id = $1 and project_id = $2 and status <> 'dropped'
      order by case priority when 'must' then 0 when 'should' then 1 else 2 end, created_at
      limit 400`,
    [tenantId, projectId],
  );
  if (!rows.length) return '';
  const lines = rows.map(
    (r) => `- ${r.ref ? `[${r.ref}] ` : ''}(${r.priority}${r.status !== 'open' ? `, ${r.status}` : ''}${r.seen_count > 1 ? `, raised ${r.seen_count}×` : ''}) ${r.text}${r.area ? ` [${r.area}]` : ''}`,
  );
  return `Project requirements register — the agreed, deduplicated source of truth. Every document, backlog item and test must trace to these; flag any gap or contradiction:\n${lines.join('\n').slice(0, budget)}`;
}

/* ───────────────────────── API (permission-checked) ───────────────────────── */

export async function listRequirements(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  const rows = await ctx.tx.query(
    `select r.id, r.ref, r.text, r.area, r.priority, r.status, r.seen_count, r.source_kind, r.source_event_id, r.source_quote, r.last_seen_at, r.created_at,
            e.title as source_call, e.starts_at as source_call_at
       from project_requirements r
       left join events e on e.tenant_id = r.tenant_id and e.id = r.source_event_id
      where r.tenant_id = $1 and r.project_id = $2
      order by case r.priority when 'must' then 0 when 'should' then 1 else 2 end, case r.status when 'open' then 0 when 'confirmed' then 1 when 'changed' then 2 when 'delivered' then 3 else 4 end, r.created_at`,
    [ctx.tenantId, projectId],
  );
  return { requirements: rows };
}

const STATUSES = ['open', 'confirmed', 'changed', 'dropped', 'delivered'] as const;
const PRIORITIES = ['must', 'should', 'could'] as const;

export async function updateRequirement(
  ctx: RecordCtx,
  id: string,
  input: { status?: (typeof STATUSES)[number]; priority?: (typeof PRIORITIES)[number]; text?: string; area?: string | null },
) {
  const r = await ctx.tx.one<{ project_id: string }>(`select project_id from project_requirements where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!r) return null;
  await projectAccess(ctx, r.project_id, 'member');
  const text = input.text?.trim();
  await ctx.tx.query(
    `update project_requirements set
        status = coalesce($3, status),
        priority = coalesce($4, priority),
        text = coalesce($5, text),
        area = case when $6 then $7 else area end,
        norm = case when $5 is not null then $8 else norm end
      where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id, input.status ?? null, input.priority ?? null, text ?? null, input.area !== undefined, input.area ?? null, text ? normReq(text) : null],
  );
  return { ok: true };
}

/** Add a requirement by hand (e.g. from a document review), deduped against the register. */
export async function addRequirement(ctx: RecordCtx, projectId: string, input: { text: string; priority?: (typeof PRIORITIES)[number]; area?: string | null }) {
  await projectAccess(ctx, projectId, 'member');
  const text = input.text.trim();
  const norm = normReq(text);
  if (!norm) return null;
  const ref = await nextRef(ctx.tx, ctx.tenantId, projectId);
  const row = await ctx.tx.one<{ id: string }>(
    `insert into project_requirements (tenant_id, project_id, ref, text, area, priority, status, source_kind, norm)
       values ($1, $2, $3, $4, $5, $6, 'confirmed', 'manual', $7)
     on conflict (tenant_id, project_id, norm) do update set last_seen_at = now()
     returning id`,
    [ctx.tenantId, projectId, ref, text.slice(0, 4000), input.area ?? null, input.priority ?? 'should', norm],
  );
  return { id: row?.id ?? null };
}
