import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { get, post, put } from '../../lib/api';
import { Spinner, useToast } from '../ui';

type Settings = { pipeline: string; previewUrl: string | null; pagesProject: string | null };

/** Preview: the running app. Shows the project's web-preview deploy (Cloudflare Pages via "Set up CI",
 *  or any hosted URL an admin pastes) live in an iframe, and lets a manager set CI up and build. */
export function ProjectPreview({ id, manage }: { id: string; manage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState('');
  const [pages, setPages] = useState('');
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const { data } = useQuery({ queryKey: ['deploy-settings', id], queryFn: () => get<Settings>(`/api/v1/projects/${id}/deploy/settings`) });
  useEffect(() => { if (data) { setUrl(data.previewUrl ?? ''); setPages(data.pagesProject ?? ''); } }, [data]);
  if (!data) return <Spinner />;
  const live = data.previewUrl;

  const act = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try { await fn(); if (ok) toast(ok); await qc.invalidateQueries({ queryKey: ['deploy-settings', id] }); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const saveUrl = () => act(() => put(`/api/v1/projects/${id}/deploy/settings`, { pipeline: data.pipeline, pagesProject: data.pagesProject, previewUrl: url.trim() || null }), url.trim() ? 'Preview URL saved' : 'Preview URL cleared');
  const savePages = () => act(() => put(`/api/v1/projects/${id}/deploy/settings`, { pipeline: data.pipeline, pagesProject: pages.trim() || null }), 'Cloudflare Pages project saved');
  const setupCi = () => act(async () => { const r = await post<{ prUrl: string | null }>(`/api/v1/projects/${id}/deploy/ci`, {}); setPrUrl(r.prUrl); }, 'CI pull request created — merge it to your default branch');
  const build = () => act(() => post(`/api/v1/projects/${id}/deploy/run`, { target: 'web_preview' }), 'Building the web preview — it appears here once the run finishes.');

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Preview — the running app</h3>
        <div className="row" style={{ gap: 8 }}>
          {live && <a className="btn sm ghost" href={live} target="_blank" rel="noreferrer noopener">Open in a new tab ↗</a>}
          {live && <button className="btn sm" onClick={() => qc.invalidateQueries({ queryKey: ['deploy-settings', id] })}>Reload</button>}
          {manage && <button className="btn sm primary" disabled={busy} onClick={build} title="Compile the current code via CI and publish the web preview">Build web preview</button>}
        </div>
      </div>
      <div className="panel-body stack" style={{ gap: 14 }}>
        {manage && (
          <div className="stack" style={{ gap: 10, padding: 12, border: '1px solid var(--line)', borderRadius: 8, background: 'var(--surface-2)' }}>
            <b className="small">Live preview from your code (Cloudflare Pages)</b>
            <div className="muted small">One-time: ① Set up CI (adds a workflow as a PR — merge it to your default branch) · ② add repo secrets CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, PAGES_PROJECT · ③ set the Pages project name below. Then Build web preview compiles the current code and shows it here; the coding-agent loop refreshes it on each approved push.</div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <button className="btn sm" disabled={busy} onClick={setupCi}>① Set up CI</button>
              {prUrl && <a className="btn sm ghost" href={prUrl} target="_blank" rel="noreferrer noopener">Open the CI pull request ↗</a>}
            </div>
            <label className="row small" style={{ gap: 8, flexWrap: 'wrap' }}>
              Cloudflare Pages project
              <input value={pages} onChange={(e) => setPages(e.target.value)} placeholder="e.g. ludoverse-web" style={{ width: 220 }} />
              <button className="btn sm" disabled={busy} onClick={savePages}>Save</button>
            </label>
          </div>
        )}
        {manage && (
          <label className="stack" style={{ gap: 4 }}>
            <span className="small muted">Or paste a hosted URL directly (any host — e.g. an AWS/CloudFront build). Overrides the built-in preview.</span>
            <div className="row" style={{ gap: 8 }}>
              <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" style={{ flex: 1, minWidth: 220 }} />
              <button className="btn sm primary" disabled={busy} onClick={saveUrl}>Save</button>
            </div>
          </label>
        )}
        {live ? (
          <div style={{ border: '1px solid var(--line)', borderRadius: 8, overflow: 'hidden', height: '68vh', background: 'var(--surface-2)' }}>
            <iframe title="App preview" src={live} style={{ width: '100%', height: '100%', border: 0 }} allow="fullscreen; autoplay" />
          </div>
        ) : (
          <p className="muted">No live preview yet. {manage ? 'Set up CI and Build web preview above, or paste a hosted URL.' : 'Ask a project manager to set the preview.'} If it doesn’t load inline (some hosts block embedding), use “Open in a new tab”.</p>
        )}
      </div>
    </section>
  );
}
