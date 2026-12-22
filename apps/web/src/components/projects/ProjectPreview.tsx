import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { get, post, put } from '../../lib/api';
import { Spinner, useToast } from '../ui';

type Settings = { pipeline: string; previewUrl: string | null; pagesProject: string | null };

/** Preview: the running app, embedded. Shows the project's preview URL (a Cloudflare Pages web-preview
 *  deploy, or any hosted URL an admin sets — e.g. an AWS-hosted build) live in an iframe. */
export function ProjectPreview({ id, manage }: { id: string; manage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const { data } = useQuery({ queryKey: ['deploy-settings', id], queryFn: () => get<Settings>(`/api/v1/projects/${id}/deploy/settings`) });
  useEffect(() => { if (data) setUrl(data.previewUrl ?? ''); }, [data]);
  if (!data) return <Spinner />;
  const live = data.previewUrl;

  const saveUrl = async () => {
    setBusy(true);
    try {
      await put(`/api/v1/projects/${id}/deploy/settings`, { pipeline: data.pipeline, pagesProject: data.pagesProject, previewUrl: url.trim() || null });
      await qc.invalidateQueries({ queryKey: ['deploy-settings', id] });
      toast(url.trim() ? 'Preview URL saved' : 'Preview URL cleared');
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const build = async () => {
    setBusy(true);
    try { await post(`/api/v1/projects/${id}/deploy/run`, { target: 'web_preview' }); toast('Building the web preview — it will appear here once the run finishes.'); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Preview — the running app</h3>
        <div className="row" style={{ gap: 8 }}>
          {live && <a className="btn sm ghost" href={live} target="_blank" rel="noreferrer noopener">Open in a new tab ↗</a>}
          {live && <button className="btn sm" onClick={() => qc.invalidateQueries({ queryKey: ['deploy-settings', id] })}>Reload</button>}
          {manage && <button className="btn sm" disabled={busy} onClick={build} title="Build a Flutter-web preview and publish it to Cloudflare Pages">Build web preview</button>}
        </div>
      </div>
      <div className="panel-body stack" style={{ gap: 12 }}>
        {manage && (
          <label className="stack" style={{ gap: 4 }}>
            <span className="small muted">Preview URL — a hosted build of the app (Cloudflare Pages auto-fills this on a web preview; for an AWS/other host, paste the URL).</span>
            <div className="row" style={{ gap: 8 }}>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" style={{ flex: 1, minWidth: 220 }} />
              <button className="btn sm primary" disabled={busy} onClick={saveUrl}>Save</button>
            </div>
          </label>
        )}
        {live ? (
          <div style={{ border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', height: '70vh', background: 'var(--surface-2)' }}>
            <iframe title="App preview" src={live} style={{ width: '100%', height: '100%', border: 0 }} allow="fullscreen; autoplay" />
          </div>
        ) : (
          <p className="muted">No live preview yet. {manage ? 'Paste a hosted URL above, or build a web preview.' : 'Ask a project manager to set the preview.'} If it doesn’t load inline (some hosts block embedding), use “Open in a new tab”.</p>
        )}
      </div>
    </section>
  );
}
