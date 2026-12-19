/**
 * Code quality & security (managers/admins): the coding standards the AI reviewer enforces, the
 * quality-gate thresholds that must pass before a submission can be approved, and connections to
 * third-party scanners (SonarQube, Checkmarx, Black Duck, Snyk, Semgrep, …). SonarQube status can be
 * refreshed here; other tools POST their result to the scanner's report endpoint from CI.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { del, get, patch, post, put } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useToast } from '../ui';

type Json = Record<string, any>;
const PROVIDERS = ['sonarqube', 'checkmarx', 'blackduck', 'snyk', 'semgrep', 'codacy', 'coverity', 'other'];
const SEV = ['low', 'medium', 'high', 'critical'];
const STATUS_CLS: Record<string, string> = { passed: 'good', failed: 'bad', error: 'bad', unknown: '' };

export function CodeQuality({ id }: { id: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { me } = useAuth();
  const slug = (me as any)?.tenant?.slug ?? '';
  const q = useQuery({ queryKey: ['code-policy', id], queryFn: () => get<{ gate: Json; scanners: Json[]; canManage: boolean }>(`/api/v1/projects/${id}/code/policy`), retry: false });
  const refresh = () => qc.invalidateQueries({ queryKey: ['code-policy', id] });

  const [gate, setGate] = useState<Json>({ standards: '', minScore: '', maxSeverity: 'high', blockOnFail: true });
  const [sc, setSc] = useState<Json>({ provider: 'sonarqube', name: '', baseUrl: '', projectKey: '', token: '', blocking: true });
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (q.data?.gate) setGate({ standards: q.data.gate.standards ?? '', minScore: q.data.gate.minScore ?? '', maxSeverity: q.data.gate.maxSeverity ?? 'high', blockOnFail: q.data.gate.blockOnFail !== false }); }, [q.data]);

  if (q.isError || !q.data?.canManage) return null;
  const saveGate = async () => {
    setBusy(true);
    try { await put(`/api/v1/projects/${id}/code/gate`, { standards: gate.standards || null, minScore: gate.minScore === '' ? null : Number(gate.minScore), maxSeverity: gate.maxSeverity, blockOnFail: !!gate.blockOnFail }); toast('Quality gate saved'); refresh(); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const addScanner = async () => {
    if (!sc.name.trim()) { toast('Name the scanner', true); return; }
    try { await post(`/api/v1/projects/${id}/code/scanners`, { provider: sc.provider, name: sc.name.trim(), baseUrl: sc.baseUrl.trim() || null, projectKey: sc.projectKey.trim() || null, token: sc.token.trim() || null, blocking: !!sc.blocking }); setSc({ provider: 'sonarqube', name: '', baseUrl: '', projectKey: '', token: '', blocking: true }); toast('Scanner added'); refresh(); }
    catch (e) { toast((e as Error).message, true); }
  };
  const act = async (sid: string, fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast(ok); refresh(); } catch (e) { toast((e as Error).message, true); } };

  return (
    <div className="panel stack" style={{ gap: 10 }}>
      <b>Code quality &amp; security</b>
      <label className="field">Coding standards &amp; rules (the AI reviewer enforces these on every submission)
        <textarea rows={3} value={gate.standards} onChange={(e) => setGate({ ...gate, standards: e.target.value })} placeholder="e.g. follow our ESLint config; no secrets in code; all new endpoints need tests; follow OWASP for auth…" />
      </label>
      <div className="row" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
        <label className="field" style={{ maxWidth: 160 }}>Min AI review score
          <input inputMode="numeric" value={gate.minScore} onChange={(e) => setGate({ ...gate, minScore: e.target.value })} placeholder="e.g. 70" />
        </label>
        <label className="field" style={{ maxWidth: 200 }}>Max allowed issue severity
          <select value={gate.maxSeverity} onChange={(e) => setGate({ ...gate, maxSeverity: e.target.value })}>{SEV.map((s) => <option key={s} value={s}>{s}</option>)}</select>
        </label>
        <label className="row small" style={{ gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={!!gate.blockOnFail} onChange={(e) => setGate({ ...gate, blockOnFail: e.target.checked })} /> Block approval until the gate passes
        </label>
        <button className="btn sm primary" disabled={busy} onClick={saveGate}>Save gate</button>
      </div>

      <div className="stack" style={{ gap: 6 }}>
        <b className="small">Security &amp; quality scanners</b>
        {(q.data.scanners ?? []).map((s) => (
          <div key={s.id} className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className={`chip ${STATUS_CLS[s.status] ?? ''}`} style={{ fontSize: 11 }}>{s.status}</span>
            <b>{s.name}</b> <span className="small muted">{s.provider}{s.blocking ? ' · blocking' : ' · advisory'}{s.lastAt ? ` · ${new Date(s.lastAt).toLocaleString()}` : ''}</span>
            {s.provider === 'sonarqube' && <button className="link-btn small" onClick={() => act(s.id, () => post(`/api/v1/projects/${id}/code/scanners/${s.id}/refresh`, {}), 'Refreshed')}>Refresh</button>}
            <button className="link-btn small" onClick={() => act(s.id, () => patch(`/api/v1/projects/${id}/code/scanners/${s.id}`, { blocking: !s.blocking }), 'Updated')}>{s.blocking ? 'Make advisory' : 'Make blocking'}</button>
            <button className="link-btn small" onClick={() => confirm(`Remove ${s.name}?`) && act(s.id, () => del(`/api/v1/projects/${id}/code/scanners/${s.id}`), 'Removed')}>Remove</button>
            {s.webhookToken && (
              <button className="link-btn small" title="Copy the webhook URL for this scanner" onClick={() => { const url = `${window.location.origin}/api/public/scan/${slug}/${s.webhookToken}`; navigator.clipboard?.writeText(url); toast('Webhook URL copied'); }}>Copy webhook URL</button>
            )}
          </div>
        ))}
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          <select value={sc.provider} onChange={(e) => setSc({ ...sc, provider: e.target.value })}>{PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}</select>
          <input placeholder="Name" value={sc.name} onChange={(e) => setSc({ ...sc, name: e.target.value })} style={{ width: 130 }} />
          <input placeholder="Server / org URL" value={sc.baseUrl} onChange={(e) => setSc({ ...sc, baseUrl: e.target.value })} style={{ width: 200 }} />
          <input placeholder="Project key" value={sc.projectKey} onChange={(e) => setSc({ ...sc, projectKey: e.target.value })} style={{ width: 150 }} />
          <input type="password" placeholder="API token" value={sc.token} onChange={(e) => setSc({ ...sc, token: e.target.value })} style={{ width: 150 }} />
          <label className="row small" style={{ gap: 4 }}><input type="checkbox" checked={!!sc.blocking} onChange={(e) => setSc({ ...sc, blocking: e.target.checked })} /> blocking</label>
          <button className="btn sm" onClick={addScanner}>Add scanner</button>
        </div>
        <p className="muted small" style={{ margin: 0 }}>SonarQube status can be refreshed here. Other tools should POST their result to <code>/api/v1/projects/{id}/code/scanners/&lt;id&gt;/report</code> from CI using a project agent key.</p>
      </div>
    </div>
  );
}
