/**
 * Semantic code search over a project's linked GitHub repo. Source files are chunked into the
 * project knowledge index (kind 'code', namespaced by project in Vectorize) so the assistant and
 * users can find code by meaning. Postgres full-text search is the fallback when Vectorize is absent.
 */
import type { AiCtx } from './ai/features';
import { embed } from './ai/router';
import type { KbCtx } from './project-knowledge';
import { indexProjectKnowledge } from './project-knowledge';
import { githubRepoOf, repoGit } from './github-app';

const txo = (c: KbCtx, readOnly = false) => ({ tenantId: c.tenantId, userId: c.userId, requestId: c.requestId ?? null, readOnly });

const CODE_EXT = new Set(['ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'go', 'rs', 'java', 'kt', 'rb', 'php', 'cs', 'cpp', 'cc', 'h', 'hpp', 'c', 'swift', 'scala', 'sql', 'sh', 'css', 'scss', 'html', 'vue', 'svelte', 'json', 'yaml', 'yml', 'toml', 'md', 'proto', 'graphql', 'tf']);
const SKIP_DIR = /(^|\/)(node_modules|dist|build|\.git|vendor|\.next|coverage|out|__pycache__)\//;

/** Whether a repo path is an indexable source file within the size budget. */
export const isIndexablePath = (path: string, size = 0): boolean =>
  !SKIP_DIR.test('/' + path) && CODE_EXT.has((path.split('.').pop() ?? '').toLowerCase()) && size <= 200_000;

/** (Re)index the source files of a project's repo into the knowledge base under kind 'code'. */
export async function indexRepoCode(c: KbCtx, projectId: string, repoId?: string): Promise<{ indexed: number; skipped: number }> {
  const repo = await c.db.tx(txo(c, true), (t) => githubRepoOf(t, c.tenantId, projectId, repoId));
  const git = await repoGit(c.env, repo.installation_id);
  const files = await git.tree(repo.repo, repo.default_branch);
  const pick = files.filter((f) => f.type === 'blob' && isIndexablePath(f.path, f.size ?? 0)).slice(0, 500);
  let indexed = 0;
  let skipped = 0;
  for (const f of pick) {
    const content = await git.file(repo.repo, f.path, repo.default_branch).catch(() => null);
    if (!content) {
      skipped++;
      continue;
    }
    await indexProjectKnowledge(c, { projectId, kind: 'code', sourceId: `code:${f.path}`, title: f.path, text: content });
    indexed++;
  }
  return { indexed, skipped };
}

export type CodeHit = { path: string; snippet: string };
const clean = (s: string) => s.replace(/^\[[^\]]*\]\s*/, '').slice(0, 500);

/** Find code passages by meaning (Vectorize, kind 'code'), with a lexical fallback. */
export async function searchCode(c: KbCtx, projectId: string, query: string, _ai?: AiCtx, topK = 12): Promise<CodeHit[]> {
  const q = query.trim().slice(0, 1500);
  if (!q) return [];
  if (c.env.VECTORIZE && c.env.AI) {
    const [vec] = await embed(c.env, [q]).catch(() => [] as number[][]);
    if (vec) {
      const res = await c.env.VECTORIZE.query(vec, { topK: topK * 3, namespace: projectId, returnMetadata: 'all' }).catch(() => null);
      const ids = (res?.matches ?? []).filter((m) => (m.metadata?.kind ?? '') === 'code').map((m) => m.id).slice(0, topK);
      if (ids.length) {
        const rows = await c.db.tx(txo(c, true), (t) =>
          t.query<{ content: string; title: string }>(
            `select c.content, k.title from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id where c.tenant_id = $1 and c.project_id = $2 and k.kind = 'code' and c.id = any($3::uuid[])`,
            [c.tenantId, projectId, ids],
          ),
        );
        if (rows.length) return rows.map((r) => ({ path: r.title, snippet: clean(r.content) }));
      }
    }
  }
  const rows = await c.db.tx(txo(c, true), (t) =>
    t.query<{ content: string; title: string }>(
      `select c.content, k.title from project_knowledge_chunks c join project_knowledge k on k.tenant_id = c.tenant_id and k.id = c.knowledge_id
        where c.tenant_id = $1 and c.project_id = $2 and k.kind = 'code' and c.tsv @@ websearch_to_tsquery('english', $3)
        order by ts_rank(c.tsv, websearch_to_tsquery('english', $3)) desc limit $4`,
      [c.tenantId, projectId, q, topK],
    ),
  );
  return rows.map((r) => ({ path: r.title, snippet: clean(r.content) }));
}
