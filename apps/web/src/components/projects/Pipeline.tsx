/**
 * Jenkins-style CI/CD pipeline view. Shows deploy environments and pipeline runs as a row of stages
 * (build → test → scan → review → deploy, configurable) with per-stage status and logs. Deploys
 * auto-create a run; stages report in from CI/the agent (POST .../pipeline/runs/:id/stage) or can be
 * marked here.
 */
import { poll } from '../../lib/autorefresh';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRealtime } from '../../lib/realtime';
import { useState } from 'react';
import { del, get, post, put } from '../../lib/api';
import { useToast } from '../ui';

type Json = Record<string, any>;
const STAGE_CLS: Record<string, { bg: string; fg: string; label: string }> = {
  pending: { bg: 'var(--surface)', fg: 'var(--muted,#64748b)', label: '○' },
  running: { bg: 'var(--info-bg,#dbeafe)', fg: 'var(--info,#2563eb)', label: '▶' },
  success: { bg: 'var(--good-bg,#dcfce7)', fg: 'var(--good,#16a34a)', label: '✓' },
  failed: { bg: 'var(--bad-bg,#fee2e2)', fg: 'var(--danger,#dc2626)', label: '✕' },
  skipped: { bg: 'var(--surface)', fg: 'var(--muted,#64748b)', label: '–' },
};
const RUN_CLS: Record<string, string> = { running: 'info', success: 'good', failed: 'bad', cancelled: '' };

export function Pipeline({ id, manage }: { id: string; manage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const cfg = useQuery({ queryKey: ['pipeline-config', id], queryFn: () => get<{ stages: string[] }>(`/api/v1/projects/${id}/pipeline/config`), retry: false });
  const envs = useQuery({ queryKey: ['pipeline-envs', id], queryFn: () => get<{ items: Json[] }>(`/api/v1/projects/${id}/pipeline/environments`), retry: false });
  const runs = useQuery({ queryKey: ['pipeline-runs', id], queryFn: () => get<{ items: Json[] }>(`/api/v1/projects/${id}/pipeline/runs`), retry: false, refetchInterval: poll(8000) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['pipeline-runs', id] }); };
  useRealtime(id, (t) => { if (t === 'pipeline') refresh(); });
  const [env, setEnv] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [stagesText, setStagesText] = useState('');
  const [newEnv, setNewEnv] = useState<Json>({ key: '', name: '', url: '' });

  if (cfg.isError) return null;
  const envList = envs.data?.items ?? [];

  const runPipeline = async () => {
    try { await post(`/api/v1/projects/${id}/pipeline/runs`, { environment: env || (envList[0]?.key ?? null), trigger: 'manual' }); toast('Pipeline run started'); refresh(); }
    catch (e) { toast((e as Error).message, true); }
  };
  const markStage = async (rid: string, stage: string, status: string) => {
    try { await post(`/api/v1/projects/${id}/pipeline/runs/${rid}/stage`, { stage, status }); qc.invalidateQueries({ queryKey: ['pipeline-runs', id] }); } catch (e) { toast((e as Error).message, true); }
  };

  return (
    <div className="panel stack" style={{ gap: 10 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <b>CI/CD pipelines</b>
        <div className="row" style={{ gap: 6, alignItems: 'center' }}>
          {envList.length > 0 && (
            <select value={env} onChange={(e) => setEnv(e.target.value)} aria-label="Environment">
              <option value="">{envList[0]?.name ?? 'Default'}</option>
              {envList.map((e) => <option key={e.id} value={e.key}>{e.name}{e.protected ? ' 🔒' : ''}</option>)}
            </select>
          )}
          <button className="btn sm primary" onClick={runPipeline}>Run pipeline</button>
        </div>
      </div>
      <p className="muted small" style={{ margin: 0 }}>Stages: {(cfg.data?.stages ?? []).join(' → ')}. Deploys start a run automatically; CI and the coding agent report each stage in.</p>

      {/* runs */}
      <div className="stack" style={{ gap: 8 }}>
        {(runs.data?.items ?? []).map((r) => (
          <div key={r.id} className="stack" style={{ gap: 6, borderTop: '1px solid var(--border,#e5e7eb)', paddingTop: 8 }}>
            <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <span className={`chip ${RUN_CLS[r.status] ?? ''}`} style={{ fontSize: 11 }}>{r.status}</span>
              {r.environment && <b>{r.environment}</b>}
              <span className="small muted">{r.trigger}{r.started_by ? ` · ${r.started_by}` : ''} · {new Date(r.created_at).toLocaleString()}</span>
              <button type="button" className="link-btn small" onClick={() => setOpen(open === r.id ? null : r.id)}>{open === r.id ? 'Hide' : 'Logs'}</button>
              {r.status === 'running' && <button type="button" className="link-btn small" onClick={async () => { try { await post(`/api/v1/projects/${id}/pipeline/runs/${r.id}/cancel`, {}); refresh(); } catch (e) { toast((e as Error).message, true); } }}>Cancel</button>}
            </div>
            {/* stage bar */}
            <div className="row" style={{ gap: 0, flexWrap: 'wrap', alignItems: 'stretch' }}>
              {(r.stages as Json[]).map((st, i) => {
                const c = STAGE_CLS[st.status] ?? STAGE_CLS.pending!;
                return (
                  <div key={i} className="row" style={{ alignItems: 'center' }}>
                    <div title={st.status} style={{ background: c.bg, color: c.fg, border: `1px solid ${c.fg}33`, borderRadius: 6, padding: '4px 10px', fontSize: 12, fontWeight: 600, minWidth: 64, textAlign: 'center' }}>
                      <span aria-hidden="true">{c.label}</span> {st.name}
                    </div>
                    {i < (r.stages as Json[]).length - 1 && <span style={{ color: 'var(--muted,#94a3b8)', padding: '0 4px' }}>→</span>}
                  </div>
                );
              })}
            </div>
            {open === r.id && (
              <div className="stack small" style={{ gap: 6, paddingLeft: 4 }}>
                {(r.stages as Json[]).map((st, i) => (
                  <div key={i}>
                    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                      <b>{st.name}</b> <span className="muted">{st.status}{st.finishedAt ? ` · ${new Date(st.finishedAt).toLocaleTimeString()}` : ''}</span>
                      {manage && r.status === 'running' && (
                        <>
                          <button className="link-btn small" onClick={() => markStage(r.id, st.name, 'success')}>mark ✓</button>
                          <button className="link-btn small" onClick={() => markStage(r.id, st.name, 'failed')}>mark ✕</button>
                        </>
                      )}
                    </div>
                    {st.log && <pre className="md-code" style={{ margin: '2px 0', whiteSpace: 'pre-wrap', fontSize: 12 }}>{st.log}</pre>}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
        {runs.data && !runs.data.items.length && <p className="muted small">No pipeline runs yet.</p>}
      </div>

      {/* config (managers) */}
      {manage && (
        <details>
          <summary className="small muted" style={{ cursor: 'pointer' }}>Configure stages &amp; environments</summary>
          <div className="stack" style={{ gap: 8, marginTop: 8 }}>
            <div className="row" style={{ gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <input style={{ width: 360 }} placeholder="Stages, comma-separated" defaultValue={(cfg.data?.stages ?? []).join(', ')} onChange={(e) => setStagesText(e.target.value)} />
              <button className="btn sm" onClick={async () => { const stages = (stagesText || (cfg.data?.stages ?? []).join(',')).split(',').map((x) => x.trim()).filter(Boolean); try { await put(`/api/v1/projects/${id}/pipeline/config`, { stages }); toast('Stages saved'); qc.invalidateQueries({ queryKey: ['pipeline-config', id] }); } catch (e) { toast((e as Error).message, true); } }}>Save stages</button>
            </div>
            <div className="stack" style={{ gap: 4 }}>
              {envList.map((e) => (
                <div key={e.id} className="row small" style={{ gap: 8, alignItems: 'center' }}>
                  <b>{e.name}</b> <span className="muted">{e.key}{e.url ? ` · ${e.url}` : ''}{e.protected ? ' · 🔒 approval required' : ''}</span>
                  <button className="link-btn small" onClick={async () => { if (!confirm(`Remove ${e.name}?`)) return; try { await del(`/api/v1/projects/${id}/pipeline/environments/${e.id}`); qc.invalidateQueries({ queryKey: ['pipeline-envs', id] }); } catch (err) { toast((err as Error).message, true); } }}>remove</button>
                </div>
              ))}
              <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                <input placeholder="key (e.g. staging)" value={newEnv.key} onChange={(e) => setNewEnv({ ...newEnv, key: e.target.value })} style={{ width: 120 }} />
                <input placeholder="Name" value={newEnv.name} onChange={(e) => setNewEnv({ ...newEnv, name: e.target.value })} style={{ width: 130 }} />
                <input placeholder="URL (optional)" value={newEnv.url} onChange={(e) => setNewEnv({ ...newEnv, url: e.target.value })} style={{ width: 200 }} />
                <button className="btn sm" onClick={async () => { if (!newEnv.key.trim() || !newEnv.name.trim()) { toast('Key and name required', true); return; } try { await post(`/api/v1/projects/${id}/pipeline/environments`, { key: newEnv.key.trim(), name: newEnv.name.trim(), url: newEnv.url.trim() || null }); setNewEnv({ key: '', name: '', url: '' }); qc.invalidateQueries({ queryKey: ['pipeline-envs', id] }); } catch (e) { toast((e as Error).message, true); } }}>Add environment</button>
              </div>
            </div>
          </div>
        </details>
      )}
    </div>
  );
}
