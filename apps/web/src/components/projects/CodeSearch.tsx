/**
 * Semantic code search over the project's linked repo. Finds source passages by meaning (Vectorize,
 * with a lexical fallback). "Reindex" re-chunks the repo so new code is searchable.
 */
import { useState } from 'react';
import { post } from '../../lib/api';
import { useToast } from '../ui';

type Hit = { path: string; snippet: string };

export function CodeSearch({ id, manage }: { id: string; manage: boolean }) {
  const toast = useToast();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [busy, setBusy] = useState(false);

  const search = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!q.trim()) return;
    setBusy(true);
    try {
      const r = await post<{ results: Hit[] }>(`/api/v1/projects/${id}/code/search`, { query: q.trim() });
      setHits(r.results);
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const reindex = async () => {
    setBusy(true);
    try {
      const r = await post<{ indexed: number; skipped: number }>(`/api/v1/projects/${id}/code/index`, {});
      toast(`Indexed ${r.indexed} files${r.skipped ? ` (${r.skipped} skipped)` : ''}`);
    } catch (err) {
      toast((err as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="Code search">
      <div className="row between center">
        <h3>Code search</h3>
        {manage && (
          <button type="button" className="link-btn small" disabled={busy} onClick={reindex}>
            Reindex repo
          </button>
        )}
      </div>
      <form className="row gap" onSubmit={search}>
        <input
          type="search"
          className="input"
          style={{ flex: 1 }}
          placeholder="Find code by meaning, e.g. &ldquo;where do we verify webhook signatures&rdquo;"
          aria-label="Search the repository code"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button type="submit" className="btn sm" disabled={busy || !q.trim()}>
          {busy ? 'Searching…' : 'Search'}
        </button>
      </form>
      {hits && !hits.length && <p className="muted small">No matches. If the repo was never indexed, use &ldquo;Reindex repo&rdquo; first.</p>}
      {hits && hits.length > 0 && (
        <ul className="list tight" style={{ marginTop: 8 }}>
          {hits.map((h, i) => (
            <li key={i}>
              <code className="small">{h.path}</code>
              <pre className="snippet" style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0', fontSize: 12, opacity: 0.85 }}>
                {h.snippet}
              </pre>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
