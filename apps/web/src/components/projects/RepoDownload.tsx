/**
 * Download the project's code as a zip (deliverable) and — for managers — allow client users to
 * download it from their portal. Team download is gated by the repo.download capability; the actual
 * fetch goes through the GitHub App, so private repos work and nobody needs direct GitHub access.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { get, getBlob, put } from '../../lib/api';
import { useToast } from '../ui';

export function RepoDownload({ id, caps, manage }: { id: string; caps: string[]; manage: boolean }) {
  const toast = useToast();
  const canDownload = manage || caps.includes('repo.download');
  const refs = useQuery({
    enabled: canDownload,
    queryKey: ['repo-refs', id],
    queryFn: () => get<{ repo: string; defaultBranch: string; tags: string[] }>(`/api/v1/projects/${id}/repo/refs`),
    retry: false,
  });
  const reposQ = useQuery({ enabled: manage, queryKey: ['work', id, 'repos'], queryFn: () => get<{ clientDownload?: boolean }>(`/api/v1/projects/${id}/work/repos`), staleTime: 60_000 });
  const [ref, setRef] = useState('');
  const [busy, setBusy] = useState(false);
  const [clientOn, setClientOn] = useState<boolean | null>(null);
  const clientEnabled = clientOn ?? !!reposQ.data?.clientDownload;

  const download = async () => {
    setBusy(true);
    try {
      const chosen = ref || refs.data?.defaultBranch || '';
      const blob = await getBlob(`/api/v1/projects/${id}/repo/archive${chosen ? `?ref=${encodeURIComponent(chosen)}` : ''}`);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${(refs.data?.repo ?? 'code').replace(/[^a-z0-9._-]+/gi, '-')}-${(chosen || 'main').replace(/[^a-z0-9._-]+/gi, '-')}.zip`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  const toggleClient = async (on: boolean) => {
    setClientOn(on);
    try { await put(`/api/v1/projects/${id}/repo/client-download`, { enabled: on }); toast(on ? 'Clients can now download the code' : 'Client code download turned off'); }
    catch (e) { setClientOn(!on); toast((e as Error).message, true); }
  };

  if (!canDownload && !manage) return null;
  return (
    <div className="panel stack" style={{ gap: 8 }}>
      <b>Code download</b>
      {canDownload ? (
        refs.isError ? (
          <p className="muted small">Link a GitHub repository through the app first (Work setup → Code repositories).</p>
        ) : (
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className="small muted">Download the code as a zip:</span>
            <select value={ref} onChange={(e) => setRef(e.target.value)} aria-label="Version">
              <option value="">{refs.data ? `${refs.data.defaultBranch} (latest)` : 'Latest'}</option>
              {(refs.data?.tags ?? []).map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <button type="button" className="btn sm primary" disabled={busy || refs.isLoading} onClick={download}>{busy ? 'Preparing…' : 'Download zip'}</button>
          </div>
        )
      ) : (
        <p className="muted small">Your role can't download the code. Ask a project manager or admin.</p>
      )}
      {manage && (
        <label className="row small" style={{ gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={clientEnabled} onChange={(e) => toggleClient(e.target.checked)} /> Let client users download the code (zip) from their portal
        </label>
      )}
    </div>
  );
}
