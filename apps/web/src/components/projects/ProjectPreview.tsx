import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { get, post } from '../../lib/api';
import { Spinner, useToast } from '../ui';

/** Preview: the running app, embedded. Shows the project's web-preview deploy (Flutter-web on Cloudflare
 *  Pages) live in an iframe; managers can (re)build it. */
export function ProjectPreview({ id, manage }: { id: string; manage: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const { data, refetch } = useQuery({ queryKey: ['deploy-settings', id], queryFn: () => get<{ previewUrl: string | null; pipeline: string }>(`/api/v1/projects/${id}/deploy/settings`) });
  if (!data) return <Spinner />;
  const url = data.previewUrl;
  const build = async () => {
    setBusy(true);
    try {
      await post(`/api/v1/projects/${id}/deploy/run`, { target: 'web_preview' });
      toast('Building the web preview — it will appear here once the run finishes.');
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Preview — the running app</h3>
        <div className="row" style={{ gap: 8 }}>
          {url && <a className="btn sm ghost" href={url} target="_blank" rel="noreferrer noopener">Open in a new tab ↗</a>}
          {url && <button className="btn sm" onClick={() => void refetch()}>Reload</button>}
          {manage && <button className="btn sm primary" disabled={busy} onClick={build}>{url ? 'Rebuild preview' : 'Build web preview'}</button>}
        </div>
      </div>
      <div className="panel-body">
        {url ? (
          <div style={{ border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', height: '72vh', background: 'var(--surface-2)' }}>
            <iframe title="App preview" src={url} style={{ width: '100%', height: '100%', border: 0 }} allow="fullscreen; autoplay" />
          </div>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <p className="muted">No live preview yet. {manage ? 'Build the web preview to run the app here.' : 'Ask a project manager to build the web preview.'}</p>
            <p className="muted small">The preview is a Flutter-web build published to Cloudflare Pages (set it up under Coding agent &rarr; CI/CD). Once a web-preview deploy finishes, the running app shows here and refreshes on each deploy. If it does not load inline, use &ldquo;Open in a new tab&rdquo;.</p>
          </div>
        )}
      </div>
    </section>
  );
}
