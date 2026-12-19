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
import { type AiCtx, chunkText, guardedChat } from './ai/features';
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
  src: { projectId: string; kind: 'call' | 'document' | 'artifact' | 'overview' | 'whatsapp' | 'code'; sourceId: string; title: string; text: string; summary?: string | null; baseLevel?: number },
): Promise<void> {
  try {
    const raw = chunkText(src.text).slice(0, 400);
    if (!raw.length && !src.summary) return;
    // Contextual Retrieval: situate each chunk within its source before embedding/indexing, so a
    // passage carries enough context to be matched on its own (title + kind prefix, cheap and
    // deterministic — no per-chunk LLM call).
    const prefix = `[${src.title.slice(0, 120)} · ${src.kind}] `;
    const base = src.baseLevel ?? 0;
    // Hierarchical chunking: leaf passages at `base`, plus (for a normal source) a summary node one
    // level up, so the index holds both the detail and the overview.
    const entries: { content: string; level: number }[] = raw.map((ch) => ({ content: prefix + ch, level: base }));
    if (src.summary && src.summary.trim() && base === 0) entries.unshift({ content: `${prefix}(overview) ${src.summary.trim().slice(0, 2000)}`, level: 1 });
    if (!entries.length) return;
    const { oldIds, ids } = await c.db.tx(tx(c), async (t) => {
      const old = await t.query<{ id: string }>(`select c.id from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id where c.tenant_id = $1 and k.source_id = $2`, [c.tenantId, src.sourceId]);
      await t.query(`delete from project_knowledge where tenant_id = $1 and source_id = $2`, [c.tenantId, src.sourceId]);
      const k = await t.one<{ id: string }>(
        `insert into project_knowledge (tenant_id, project_id, kind, source_id, title, chunk_count) values ($1,$2,$3,$4,$5,$6) returning id`,
        [c.tenantId, src.projectId, src.kind, src.sourceId, src.title.slice(0, 300), entries.length],
      );
      const out: string[] = [];
      for (let i = 0; i < entries.length; i++) {
        const r = await t.one<{ id: string }>(`insert into project_knowledge_chunks (tenant_id, project_id, knowledge_id, idx, content, level) values ($1,$2,$3,$4,$5,$6) returning id`, [c.tenantId, src.projectId, k!.id, i, entries[i]!.content, entries[i]!.level]);
        out.push(r!.id);
      }
      return { oldIds: old.map((o) => o.id), ids: out };
    });
    if (vectorizeOn(c.env)) {
      if (oldIds.length) await c.env.VECTORIZE!.deleteByIds(oldIds).catch(() => undefined);
      const texts = entries.map((e) => e.content);
      for (let i = 0; i < texts.length; i += 50) {
        const batch = texts.slice(i, i + 50);
        const vectors = await embed(c.env, batch);
        await c.env.VECTORIZE!.upsert(vectors.map((values, j) => ({ id: ids[i + j]!, values, namespace: src.projectId, metadata: { kind: src.kind, sourceId: src.sourceId } })));
      }
    }
  } catch {
    // best-effort: never let indexing break the caller's flow
  }
}

/**
 * RAPTOR-style project rollup: build a single top-level (level 2) overview node from every source's
 * summary, so a broad question can retrieve the project as a whole. Cheap — concatenates existing
 * summaries, no new LLM call. Call after (re)indexing.
 */
export async function buildProjectOverview(c: KbCtx, projectId: string): Promise<void> {
  try {
    const sums = await c.db.tx(tx(c, true), (t) =>
      t.query<{ title: string; content: string }>(
        `select k.title, c.content from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id
          where c.tenant_id = $1 and c.project_id = $2 and c.level = 1 and k.kind <> 'overview' limit 100`,
        [c.tenantId, projectId],
      ),
    );
    if (sums.length < 2) return; // not enough to roll up
    const text = sums.map((s) => `${s.title}: ${s.content.replace(/^\[[^\]]*\]\s*\(overview\)\s*/, '')}`).join('\n\n');
    await indexProjectKnowledge(c, { projectId, kind: 'overview', sourceId: projectId, title: 'Project overview', text, baseLevel: 2 });
  } catch {
    /* best-effort */
  }
}

/**
 * Backfill: index this project's existing calls and read documents, and populate the requirements
 * register from the analyses already saved on past calls. Lets increments land on live projects
 * without re-analysing everything. Returns what it touched.
 */
export async function reindexProject(c: KbCtx, projectId: string): Promise<{ calls: number; documents: number; whatsappChats: number; requirementsAdded: number }> {
  const { calls, docs } = await c.db.tx(tx(c, true), async (t) => ({
    calls: await t.query<{ id: string; title: string; transcript: string | null; analysis: { summary?: string | null; requirements?: { text: string; priority: 'must' | 'should' | 'could'; area?: string | null }[] } | null }>(
      `select e.id, e.title, n.transcript, n.analysis
         from events e join meeting_notes n on n.tenant_id = e.tenant_id and n.event_id = e.id
        where e.tenant_id = $1 and e.related_object = 'project' and e.related_id = $2 and (n.transcript is not null or n.analysis is not null)
        order by e.starts_at`,
      [c.tenantId, projectId],
    ),
    docs: await t.query<{ id: string; title: string; text_content: string | null; summary: string | null }>(
      `select id, title, text_content, summary from project_documents where tenant_id = $1 and project_id = $2 and read_status = 'read' and text_content is not null`,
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
    if (call.analysis)
      await c.db
        .tx(tx(c), (t) => import('./project-graph').then((g) => g.buildGraphFromCall(t, c.tenantId, projectId, { eventId: call.id, title: call.title, analysis: call.analysis as { requirements?: { text: string; area?: string | null }[]; decisions?: string[]; risks?: string[] } })))
        .catch(() => undefined);
    if (call.transcript) await indexProjectKnowledge(c, { projectId, kind: 'call', sourceId: call.id, title: call.title, text: call.transcript, summary: call.analysis?.summary ?? null });
  }
  for (const d of docs) if (d.text_content) await indexProjectKnowledge(c, { projectId, kind: 'document', sourceId: d.id, title: d.title, text: d.text_content, summary: d.summary });
  // WhatsApp project chats: one knowledge source per chat, built from its messages
  const chats = await c.db.tx(tx(c, true), (t) => t.query<{ id: string; title: string }>(`select id, title from project_chats where tenant_id = $1 and project_id = $2`, [c.tenantId, projectId]));
  let whatsappChats = 0;
  for (const ch of chats) {
    const msgs = await c.db.tx(tx(c, true), (t) =>
      t.query<{ at: string; sender: string; side: string; body: string }>(`select to_char(at, 'YYYY-MM-DD HH24:MI') as at, sender, side, body from project_chat_messages where tenant_id = $1 and chat_id = $2 order by at`, [c.tenantId, ch.id]),
    );
    if (!msgs.length) continue;
    const text = msgs.map((m) => `${m.at} ${m.sender} (${m.side}): ${m.body}`).join('\n');
    await indexProjectKnowledge(c, { projectId, kind: 'whatsapp', sourceId: ch.id, title: `WhatsApp: ${ch.title}`, text });
    whatsappChats++;
  }
  await buildProjectOverview(c, projectId); // RAPTOR-style top-level rollup
  return { calls: calls.length, documents: docs.length, whatsappChats, requirementsAdded };
}

/**
 * CRAG relevance grading: ask a small model whether the retrieved passages actually answer the query.
 * Returns 'good' | 'partial' | 'poor'. Fails safe to 'good' (so an error never triggers extra cost).
 */
async function gradeRelevance(ai: AiCtx, query: string, context: string): Promise<'good' | 'partial' | 'poor'> {
  try {
    const res = await guardedChat(ai, {
      task: 'summary',
      containsPii: true,
      maxTokens: 20,
      temperature: 0,
      json: true,
      messages: [
        { role: 'system', content: 'Judge whether the passages contain the information needed to address the request. Reply JSON only: {"grade":"good"|"partial"|"poor"}.' },
        { role: 'user', content: `Request: ${query.slice(0, 500)}\n\nPassages:\n${context.slice(0, 3500)}` },
      ],
    });
    const g = JSON.parse(res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1)).grade;
    return g === 'poor' || g === 'partial' ? g : 'good';
  } catch {
    return 'good';
  }
}

/**
 * Adaptive / Agentic RAG with a Corrective-RAG (CRAG) loop. Routes by need and spends effort only
 * where it pays:
 *   · if the project has nothing indexed, skip retrieval entirely (no model calls);
 *   · planning retrieves with full query transformation, a step with hybrid + rerank;
 *   · the result is graded for relevance, and on a weak grade a corrective pass re-retrieves with
 *     query transformation and a wider budget.
 * This is the single entry point the delivery pipeline should call. '' when nothing is relevant.
 */
export async function retrieveAdaptive(ai: AiCtx, projectId: string, query: string, mode: 'plan' | 'step'): Promise<string> {
  try {
    // Adaptive routing: don't spend anything on a project with no knowledge yet
    const has = await ai.db.tx(tx(ai, true), (t) => t.one<{ n: number }>(`select count(*)::int as n from project_knowledge_chunks where tenant_id = $1 and project_id = $2`, [ai.tenantId, projectId]));
    if (!has?.n) return '';
    const transform = mode === 'plan';
    let ctx = await retrieveProjectKnowledge(ai, projectId, query, transform ? { transformWith: ai } : {});
    if (!ctx) {
      // corrective: a step that found nothing tries again with query transformation
      return transform ? '' : await retrieveProjectKnowledge(ai, projectId, query, { transformWith: ai });
    }
    // CRAG: grade, and correct a weak result with a transformed, wider retrieval
    const grade = await gradeRelevance(ai, query, ctx);
    if (grade !== 'good') {
      const better = await retrieveProjectKnowledge(ai, projectId, query, { transformWith: ai, topK: 14, budget: 11000 });
      if (better) ctx = better;
    }
    return ctx;
  } catch {
    return '';
  }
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

type Hit = { id: string; content: string; title: string; kind: string; level: number };
const RRF_K = 60; // reciprocal-rank-fusion constant (standard)
const LEVEL_LABEL: Record<number, string> = { 0: '', 1: 'overview', 2: 'project overview' };

/** Semantic candidates for one query vector from Vectorize (project namespace), in rank order. */
async function vquery(c: KbCtx, projectId: string, vec: number[], n: number): Promise<string[]> {
  const res = await c.env.VECTORIZE!.query(vec, { topK: n, namespace: projectId, returnMetadata: 'none' });
  return res.matches.map((m) => m.id);
}

/** Lexical candidates from Postgres full-text search, in rank order. */
async function lexicalHits(c: KbCtx, projectId: string, query: string, n: number): Promise<Hit[]> {
  return c.db.tx(tx(c, true), (t) =>
    t.query<Hit>(
      `select c.id, c.content, k.title, k.kind, c.level
         from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id
        where c.tenant_id = $1 and c.project_id = $2 and c.tsv @@ websearch_to_tsquery('english', $3)
        order by ts_rank(c.tsv, websearch_to_tsquery('english', $3)) desc
        limit $4`,
      [c.tenantId, projectId, query, n],
    ),
  );
}

/** Query Transformation — Multi-Query: rephrase the search intent a couple of ways to widen recall. */
async function multiQuery(ai: AiCtx, q: string): Promise<string[]> {
  try {
    const res = await guardedChat(ai, {
      task: 'summary',
      containsPii: true,
      maxTokens: 160,
      temperature: 0.3,
      json: true,
      messages: [
        { role: 'system', content: 'Rewrite the search intent as two alternative queries that would surface relevant project material (requirements, call notes, documents). Reply JSON only: {"queries":["…","…"]}.' },
        { role: 'user', content: q },
      ],
    });
    const j = JSON.parse(res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1)) as { queries?: unknown };
    return Array.isArray(j.queries) ? (j.queries.filter((x) => typeof x === 'string') as string[]).slice(0, 2) : [];
  } catch {
    return [];
  }
}

/** Query Transformation — HyDE: draft a hypothetical answer passage to embed (often matches better). */
async function hyde(ai: AiCtx, q: string): Promise<string> {
  try {
    const res = await guardedChat(ai, {
      task: 'summary',
      containsPii: true,
      maxTokens: 220,
      temperature: 0.3,
      messages: [
        { role: 'system', content: 'Write a short, plausible paragraph (4–6 sentences) that would directly satisfy this requirement or query, as if excerpted from a project document. No preamble.' },
        { role: 'user', content: q },
      ],
    });
    return res.text.trim().slice(0, 1200);
  } catch {
    return '';
  }
}

/** Cross-Encoder Reranking: re-score the fused candidates against the query with a reranker model. */
async function rerank(env: Env, query: string, hits: Hit[], topK: number): Promise<Hit[]> {
  if (!env.AI || hits.length <= 1) return hits.slice(0, topK);
  try {
    const model = env.AI_RERANK_MODEL ?? '@cf/baai/bge-reranker-base';
    const run = env.AI.run as unknown as (m: string, i: unknown) => Promise<{ response?: { id: number; score: number }[] }>;
    const res = await run(model, { query, contexts: hits.map((h) => ({ text: h.content })) });
    const ranked = res?.response;
    if (!Array.isArray(ranked) || !ranked.length) return hits.slice(0, topK);
    return ranked
      .map((r) => hits[r.id])
      .filter((h): h is Hit => !!h)
      .slice(0, topK);
  } catch {
    return hits.slice(0, topK);
  }
}

/**
 * Retrieve the passages most relevant to `query` from this project's knowledge, as an advanced RAG
 * pipeline:
 *   1. Query Transformation (optional, `transformWith`): Multi-Query rephrasings + a HyDE hypothetical.
 *   2. Hybrid search: semantic (Vectorize) over every query/HyDE vector + lexical (Postgres FTS) over
 *      every query, fused with Reciprocal Rank Fusion.
 *   3. Cross-Encoder Reranking of the fused candidate pool against the original query.
 * Returns the top passages formatted for an agent prompt, within a char budget. '' on empty/failure.
 */
export async function retrieveProjectKnowledge(
  c: KbCtx,
  projectId: string,
  query: string,
  opts: { topK?: number; budget?: number; transformWith?: AiCtx } = {},
): Promise<string> {
  try {
    const topK = opts.topK ?? 10;
    const budget = opts.budget ?? 9000;
    const base = query.slice(0, 1500).trim();
    if (!base) return '';
    const pool = Math.max(topK * 3, 24);

    // 1. Query Transformation
    let queries = [base];
    let hydeText = '';
    if (opts.transformWith) {
      const [variants, hypo] = await Promise.all([multiQuery(opts.transformWith, base), hyde(opts.transformWith, base)]);
      queries = [...new Set([base, ...variants])].slice(0, 4);
      hydeText = hypo;
    }

    // 2. Hybrid candidate gathering across all queries (+ HyDE), fused with RRF
    const score = new Map<string, number>();
    const bump = (id: string, rank: number) => score.set(id, (score.get(id) ?? 0) + 1 / (RRF_K + rank));
    if (vectorizeOn(c.env)) {
      const toEmbed = hydeText ? [...queries, hydeText] : queries;
      const vecs = await embed(c.env, toEmbed).catch(() => [] as number[][]);
      const semLists = await Promise.all(vecs.map((v) => vquery(c, projectId, v, pool).catch(() => [] as string[])));
      for (const list of semLists) list.forEach((id, i) => bump(id, i));
    }
    const lexLists = await Promise.all(queries.map((q) => lexicalHits(c, projectId, q, pool).catch(() => [] as Hit[])));
    const have = new Map<string, Hit>();
    for (const list of lexLists) {
      list.forEach((h, i) => bump(h.id, i));
      for (const h of list) have.set(h.id, h);
    }
    if (!score.size) return '';

    // fetch content for the fused pool, then rerank against the original query
    const poolIds = [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, pool).map(([id]) => id);
    const missing = poolIds.filter((id) => !have.has(id));
    if (missing.length) {
      const rows = await c.db.tx(tx(c, true), (t) =>
        t.query<Hit>(`select c.id, c.content, k.title, k.kind, c.level from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id where c.tenant_id = $1 and c.id = any($2::uuid[])`, [c.tenantId, missing]),
      );
      for (const r of rows) have.set(r.id, r);
    }
    const poolHits = poolIds.map((id) => have.get(id)).filter((h): h is Hit => !!h);

    // 3. Cross-Encoder Reranking
    const top = await rerank(c.env, base, poolHits, topK);

    const parts: string[] = [];
    let left = budget;
    for (const h of top) {
      if (left <= 200) break;
      const body = h.content.replace(/^\[[^\]]*\]\s*(\(overview\)\s*)?/, ''); // strip the stored context prefix for display
      const take = body.slice(0, Math.min(left - 100, 1200));
      const tag = LEVEL_LABEL[h.level] ? `${h.kind}, ${LEVEL_LABEL[h.level]}` : h.kind;
      parts.push(`[${tag}: ${h.title}]\n${take}`);
      left -= take.length + h.title.length;
    }
    return parts.length
      ? `Relevant source material, retrieved for this step (hybrid search + reranking over the project's calls, documents and prior work — cite or reconcile it, don't ignore it):\n\n${parts.join('\n\n')}`
      : '';
  } catch {
    return '';
  }
}
