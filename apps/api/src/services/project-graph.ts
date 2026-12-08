/**
 * GraphRAG: build and query a lightweight project knowledge graph. Nodes are requirements, modules,
 * decisions, stakeholders, risks and calls; edges record how they connect. The graph is extracted from
 * call analyses, and `graphContextFor` turns a step's query into a structured neighbourhood — the
 * modules it touches, their requirements, the decisions around them and the calls they came from — so
 * the agents reason over relationships, not just similar text. Everything here is best-effort and never
 * throws into the caller.
 */
import type { Tx } from '../lib/db';

type Kind = 'requirement' | 'module' | 'decision' | 'stakeholder' | 'risk' | 'call';
type Rel = 'raised_in' | 'made_in' | 'belongs_to' | 'in_call' | 'relates_to' | 'depends_on' | 'addresses';

const norm = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);

async function upsertNode(tx: Tx, tenantId: string, projectId: string, kind: Kind, label: string, opts: { ref?: string | null } = {}): Promise<string | null> {
  const n = norm(label);
  if (!n) return null;
  const r = await tx.one<{ id: string }>(
    `insert into project_graph_nodes (tenant_id, project_id, kind, label, ref, norm)
       values ($1,$2,$3,$4,$5,$6)
     on conflict (tenant_id, project_id, kind, norm) do update set label = excluded.label, ref = coalesce(project_graph_nodes.ref, excluded.ref), updated_at = now()
     returning id`,
    [tenantId, projectId, kind, label.slice(0, 2000), opts.ref ?? null, n],
  );
  return r?.id ?? null;
}

async function upsertEdge(tx: Tx, tenantId: string, projectId: string, src: string | null, rel: Rel, dst: string | null) {
  if (!src || !dst || src === dst) return;
  await tx.query(
    `insert into project_graph_edges (tenant_id, project_id, src_id, rel, dst_id) values ($1,$2,$3,$4,$5)
       on conflict (tenant_id, project_id, src_id, rel, dst_id) do nothing`,
    [tenantId, projectId, src, rel, dst],
  );
}

type CallAnalysisLite = {
  requirements?: { text: string; area?: string | null }[];
  decisions?: string[];
  risks?: string[];
};

/** Extract graph nodes/edges from one analysed call. Best-effort. */
export async function buildGraphFromCall(
  tx: Tx,
  tenantId: string,
  projectId: string,
  call: { eventId: string; title: string; analysis: CallAnalysisLite; people?: { name: string; side?: string }[] },
): Promise<void> {
  try {
    const callNode = await upsertNode(tx, tenantId, projectId, 'call', call.title || 'Call', { ref: call.eventId });
    for (const p of call.people ?? []) {
      if (!p?.name) continue;
      const s = await upsertNode(tx, tenantId, projectId, 'stakeholder', p.name);
      await upsertEdge(tx, tenantId, projectId, s, 'in_call', callNode);
    }
    for (const req of call.analysis.requirements ?? []) {
      if (!req?.text) continue;
      const r = await upsertNode(tx, tenantId, projectId, 'requirement', req.text);
      await upsertEdge(tx, tenantId, projectId, r, 'raised_in', callNode);
      if (req.area) {
        const m = await upsertNode(tx, tenantId, projectId, 'module', req.area);
        await upsertEdge(tx, tenantId, projectId, r, 'belongs_to', m);
      }
    }
    for (const d of call.analysis.decisions ?? []) {
      if (!d) continue;
      const n = await upsertNode(tx, tenantId, projectId, 'decision', d);
      await upsertEdge(tx, tenantId, projectId, n, 'made_in', callNode);
    }
    for (const rk of call.analysis.risks ?? []) {
      if (!rk) continue;
      await upsertNode(tx, tenantId, projectId, 'risk', rk);
    }
  } catch {
    /* best-effort */
  }
}

/**
 * Graph-aware context for a step: match the query against module and requirement nodes, then traverse
 * one hop to the connected requirements, decisions and source calls, formatted for the agent prompt.
 * Complements vector retrieval with the graph's structure. '' when nothing matches or on failure.
 */
export async function graphContextFor(tx: Tx, tenantId: string, projectId: string, query: string, budget = 4000): Promise<string> {
  try {
    const terms = [...new Set(query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3))].slice(0, 12);
    if (!terms.length) return '';
    const like = terms.map((w) => `%${w.replace(/[%_\\]/g, '')}%`);
    // seed: modules and requirements whose label matches any query term
    const seeds = await tx.query<{ id: string; kind: string; label: string }>(
      `select id, kind, label from project_graph_nodes
        where tenant_id = $1 and project_id = $2 and kind in ('module', 'requirement') and label ilike any($3::text[])
        limit 12`,
      [tenantId, projectId, like],
    );
    if (!seeds.length) return '';
    const seedIds = seeds.map((s) => s.id);
    // one-hop neighbourhood in either direction
    const edges = await tx.query<{ src_id: string; rel: string; dst_id: string; src_kind: string; src_label: string; dst_kind: string; dst_label: string }>(
      `select e.src_id, e.rel, e.dst_id, ns.kind as src_kind, ns.label as src_label, nd.kind as dst_kind, nd.label as dst_label
         from project_graph_edges e
         join project_graph_nodes ns on ns.tenant_id = e.tenant_id and ns.id = e.src_id
         join project_graph_nodes nd on nd.tenant_id = e.tenant_id and nd.id = e.dst_id
        where e.tenant_id = $1 and e.project_id = $2 and (e.src_id = any($3::uuid[]) or e.dst_id = any($3::uuid[]))
        limit 200`,
      [tenantId, projectId, seedIds],
    );
    if (!edges.length) return seeds.map((s) => `- ${s.kind}: ${s.label}`).join('\n').slice(0, budget);
    // group relations by module for a readable neighbourhood
    const lines: string[] = [];
    const seen = new Set<string>();
    for (const s of seeds) {
      const rel = edges.filter((e) => e.src_id === s.id || e.dst_id === s.id);
      const conn = rel
        .map((e) => (e.src_id === s.id ? `${e.rel} → ${e.dst_kind}: ${e.dst_label}` : `${e.src_kind}: ${e.src_label} → ${e.rel}`))
        .filter((x) => !seen.has(x) && seen.add(x))
        .slice(0, 8);
      lines.push(`- ${s.kind} "${s.label}"${conn.length ? `\n    ${conn.join('\n    ')}` : ''}`);
    }
    return `Knowledge graph — how the relevant pieces connect (requirements, their modules, the decisions around them and the calls they came from):\n${lines.join('\n').slice(0, budget)}`;
  } catch {
    return '';
  }
}
