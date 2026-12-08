/**
 * Project knowledge index for retrieval (RAG). Calls, client documents and delivery artifacts are
 * chunked into project_knowledge_chunks so an AI-delivery step can retrieve the few most relevant
 * passages across everything the project knows, instead of being handed truncated blobs.
 *
 * Semantic search runs through Cloudflare Vectorize when it (and the Workers AI embedding binding) are
 * configured — vectors are namespaced by project id, so retrieval is naturally project-isolated. When
 * Vectorize is absent, a Postgres full-text query over the stored tsvector gives a solid lexical
 * fallback. Indexing is best-effort: a failure is swallowed so it never blocks analysing a call,
 * reading a document, or running a delivery.
 */
import type { Env } from '../env';
import type { Db } from '../lib/db';
import { embed } from './ai/router';
import { chunkText } from './ai/features';
import { upsertRequirementsFromCall } from './requirements';

export type KbCtx = { env: Env; db: Db; tenantId: string; userId: string | null; requestId?: string };
const tx = (c: KbCtx, readOnly = false) => ({ tenantId: c.tenantId, userId: c.userId, requestId: c.requestId ?? null, readOnly });
const vectorizeOn = (env: Env) => !!(env.VECTORIZE && env.AI);

/**
 * (Re)index one source into the project knowledge base. Replaces any previous chunks for that source,
 * so re-analysing a call or re-reading a document simply refreshes it. Never throws.
 */
export async function indexProjectKnowledge(
  c: KbCtx,
  src: { projectId: string; kind: 'call' | 'document' | 'artifact'; sourceId: string; title: string; text: string },
): Promise<void> {
  try {
    const chunks = chunkText(src.text).slice(0, 400);
    if (!chunks.length) return;
    const { oldIds, ids } = await c.db.tx(tx(c), async (t) => {
      const old = await t.query<{ id: string }>(`select c.id from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id where c.tenant_id = $1 and k.source_id = $2`, [c.tenantId, src.sourceId]);
      await t.query(`delete from project_knowledge where tenant_id = $1 and source_id = $2`, [c.tenantId, src.sourceId]);
      const k = await t.one<{ id: string }>(
        `insert into project_knowledge (tenant_id, project_id, kind, source_id, title, chunk_count) values ($1,$2,$3,$4,$5,$6) returning id`,
        [c.tenantId, src.projectId, src.kind, src.sourceId, src.title.slice(0, 300), chunks.length],
      );
      const out: string[] = [];
      for (let i = 0; i < chunks.length; i++) {
        const r = await t.one<{ id: string }>(`insert into project_knowledge_chunks (tenant_id, project_id, knowledge_id, idx, content) values ($1,$2,$3,$4,$5) returning id`, [c.tenantId, src.projectId, k!.id, i, chunks[i]]);
        out.push(r!.id);
      }
      return { oldIds: old.map((o) => o.id), ids: out };
    });
    if (vectorizeOn(c.env)) {
      if (oldIds.length) await c.env.VECTORIZE!.deleteByIds(oldIds).catch(() => undefined);
      for (let i = 0; i < chunks.length; i += 50) {
        const batch = chunks.slice(i, i + 50);
        const vectors = await embed(c.env, batch);
        await c.env.VECTORIZE!.upsert(vectors.map((values, j) => ({ id: ids[i + j]!, values, namespace: src.projectId, metadata: { kind: src.kind, sourceId: src.sourceId } })));
      }
    }
  } catch {
    // best-effort: never let indexing break the caller's flow
  }
}

/**
 * Backfill: index this project's existing calls and read documents, and populate the requirements
 * register from the analyses already saved on past calls. Lets increments land on live projects
 * without re-analysing everything. Returns what it touched.
 */
export async function reindexProject(c: KbCtx, projectId: string): Promise<{ calls: number; documents: number; requirementsAdded: number }> {
  const { calls, docs } = await c.db.tx(tx(c, true), async (t) => ({
    calls: await t.query<{ id: string; title: string; transcript: string | null; analysis: { requirements?: { text: string; priority: 'must' | 'should' | 'could'; area?: string | null }[] } | null }>(
      `select e.id, e.title, n.transcript, n.analysis
         from events e join meeting_notes n on n.tenant_id = e.tenant_id and n.event_id = e.id
        where e.tenant_id = $1 and e.related_object = 'project' and e.related_id = $2 and (n.transcript is not null or n.analysis is not null)
        order by e.starts_at`,
      [c.tenantId, projectId],
    ),
    docs: await t.query<{ id: string; title: string; text_content: string | null }>(
      `select id, title, text_content from project_documents where tenant_id = $1 and project_id = $2 and read_status = 'read' and text_content is not null`,
      [c.tenantId, projectId],
    ),
  }));
  let requirementsAdded = 0;
  for (const call of calls) {
    const reqs = call.analysis?.requirements ?? [];
    if (reqs.length)
      await c.db
        .tx(tx(c), (t) => upsertRequirementsFromCall(t, c.tenantId, projectId, call.id, reqs))
        .then((r) => {
          requirementsAdded += r.added;
        })
        .catch(() => undefined);
    if (call.transcript) await indexProjectKnowledge(c, { projectId, kind: 'call', sourceId: call.id, title: call.title, text: call.transcript });
  }
  for (const d of docs) if (d.text_content) await indexProjectKnowledge(c, { projectId, kind: 'document', sourceId: d.id, title: d.title, text: d.text_content });
  return { calls: calls.length, documents: docs.length, requirementsAdded };
}

/** Remove a source from the index (e.g. a deleted document). Never throws. */
export async function dropProjectKnowledge(c: KbCtx, sourceId: string): Promise<void> {
  try {
    const ids = await c.db.tx(tx(c, true), (t) => t.query<{ id: string }>(`select c.id from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id where c.tenant_id = $1 and k.source_id = $2`, [c.tenantId, sourceId]));
    await c.db.tx(tx(c), (t) => t.query(`delete from project_knowledge where tenant_id = $1 and source_id = $2`, [c.tenantId, sourceId]));
    if (vectorizeOn(c.env) && ids.length) await c.env.VECTORIZE!.deleteByIds(ids.map((x) => x.id)).catch(() => undefined);
  } catch {
    /* best-effort */
  }
}

type Hit = { id: string; content: string; title: string; kind: string };
const RRF_K = 60; // reciprocal-rank-fusion constant (standard)

/** Semantic candidates from Vectorize (project namespace), in rank order. [] when Vectorize is off. */
async function semanticIds(c: KbCtx, projectId: string, query: string, n: number): Promise<string[]> {
  if (!vectorizeOn(c.env)) return [];
  const [vec] = await embed(c.env, [query]);
  const res = await c.env.VECTORIZE!.query(vec!, { topK: n, namespace: projectId, returnMetadata: 'none' });
  return res.matches.map((m) => m.id);
}

/** Lexical candidates from Postgres full-text search, in rank order. */
async function lexicalHits(c: KbCtx, projectId: string, query: string, n: number): Promise<Hit[]> {
  return c.db.tx(tx(c, true), (t) =>
    t.query<Hit>(
      `select c.id, c.content, k.title, k.kind
         from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id
        where c.tenant_id = $1 and c.project_id = $2 and c.tsv @@ websearch_to_tsquery('english', $3)
        order by ts_rank(c.tsv, websearch_to_tsquery('english', $3)) desc
        limit $4`,
      [c.tenantId, projectId, query, n],
    ),
  );
}

/**
 * Hybrid retrieval: run semantic (Vectorize) and lexical (Postgres FTS) search in parallel and fuse the
 * two rankings with Reciprocal Rank Fusion, so a passage that either embedding similarity OR keyword
 * match finds relevant surfaces — the recall of both with the precision of their agreement. Returns the
 * fused top-K passages formatted for an agent prompt, within a char budget. '' on empty/failure.
 */
export async function retrieveProjectKnowledge(c: KbCtx, projectId: string, query: string, topK = 10, budget = 9000): Promise<string> {
  try {
    const q = query.slice(0, 1500).trim();
    if (!q) return '';
    const pool = Math.max(topK * 2, 20);
    const [sem, lex] = await Promise.all([semanticIds(c, projectId, q, pool).catch(() => [] as string[]), lexicalHits(c, projectId, q, pool).catch(() => [] as Hit[])]);
    // Reciprocal Rank Fusion over the two ranked lists, keyed by chunk id
    const score = new Map<string, number>();
    sem.forEach((id, i) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + i)));
    lex.forEach((h, i) => score.set(h.id, (score.get(h.id) ?? 0) + 1 / (RRF_K + i)));
    if (!score.size) return '';
    const ranked = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, topK).map(([id]) => id);
    // fetch content for any ids we don't already have from the lexical list
    const have = new Map(lex.map((h) => [h.id, h]));
    const missing = ranked.filter((id) => !have.has(id));
    if (missing.length) {
      const rows = await c.db.tx(tx(c, true), (t) =>
        t.query<Hit>(`select c.id, c.content, k.title, k.kind from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id where c.tenant_id = $1 and c.id = any($2::uuid[])`, [c.tenantId, missing]),
      );
      for (const r of rows) have.set(r.id, r);
    }
    const parts: string[] = [];
    let left = budget;
    for (const id of ranked) {
      const h = have.get(id);
      if (!h || left <= 200) continue;
      const take = h.content.slice(0, Math.min(left - 100, 1200));
      parts.push(`[${h.kind}: ${h.title}]\n${take}`);
      left -= take.length + h.title.length;
    }
    return parts.length ? `Relevant source material, retrieved for this step (hybrid search over the project's calls, documents and prior work — cite or reconcile it, don't ignore it):\n\n${parts.join('\n\n')}` : '';
  } catch {
    return '';
  }
}
