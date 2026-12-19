/**
 * Website — continuous improvement tab. Point the project at your live site, run an on-demand
 * analysis (SEO / performance / content & trends / accessibility / how well it showcases your
 * offerings), then turn findings into improvement work items for a local agent (via the Sanchalan
 * MCP — set up in the Coding agent tab), the in-server coder, or SanchalanAI. Nothing changes your
 * site here; this reads it and files a backlog, and you review every change before it ships.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { get, post, put } from '../../lib/api';
import { Spinner, useToast } from '../ui';

type Json = Record<string, any>;
const DIM_LABEL: Record<string, string> = { seo: 'SEO & metadata', performance: 'Performance', content: 'Content & trends', accessibility: 'Accessibility & best practices', offerings: 'Offerings & showcase' };
const IMPL_LABEL: Record<string, string> = { local: 'Local agent (via MCP)', in_server: 'In-server coder', sanchalan_ai: 'SanchalanAI' };
const SEV_CLS: Record<string, string> = { critical: 'bad', high: 'warn', medium: 'info', low: '' };

export function WebsiteTab({ id, member, onOpenAgent }: { id: string; member: boolean; manage: boolean; onOpenAgent: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const cfgQ = useQuery({ queryKey: ['website-config', id], queryFn: () => get<{ config: Json | null; implementers: string[]; dimensions: string[] }>(`/api/v1/projects/${id}/website/config`) });
  const auditsQ = useQuery({ queryKey: ['website-audits', id], queryFn: () => get<{ items: Json[] }>(`/api/v1/projects/${id}/website/audits`) });

  const dims = cfgQ.data?.dimensions ?? ['seo', 'performance', 'content', 'accessibility', 'offerings'];
  const impls = cfgQ.data?.implementers ?? ['local', 'in_server', 'sanchalan_ai'];
  const cfg = cfgQ.data?.config;

  // config form
  const [urls, setUrls] = useState('');
  const [implementer, setImplementer] = useState('local');
  const [chosenDims, setChosenDims] = useState<string[]>(dims);
  const [notes, setNotes] = useState('');
  const [editing, setEditing] = useState(false);
  const startEdit = () => {
    setUrls((cfg?.urls ?? []).join('\n'));
    setImplementer(cfg?.defaultImplementer ?? 'local');
    setChosenDims(cfg?.dimensions ?? dims);
    setNotes(cfg?.notes ?? '');
    setEditing(true);
  };

  const [running, setRunning] = useState(false);
  const [auditId, setAuditId] = useState<string | null>(null);
  const selectedAudit = auditId ?? (auditsQ.data?.items?.[0]?.id ?? null);
  const auditQ = useQuery({ enabled: !!selectedAudit, queryKey: ['website-audit', id, selectedAudit], queryFn: () => get<{ audit: Json; findings: Json[] }>(`/api/v1/projects/${id}/website/audits/${selectedAudit}`) });

  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [promoteImpl, setPromoteImpl] = useState('');
  const pickedIds = useMemo(() => Object.keys(picked).filter((k) => picked[k]), [picked]);

  const saveConfig = async () => {
    const list = urls.split(/[\s,]+/).map((u) => u.trim()).filter(Boolean);
    if (!list.length) { toast('Add at least one website URL', true); return; }
    try {
      await put(`/api/v1/projects/${id}/website/config`, { urls: list, defaultImplementer: implementer, dimensions: chosenDims.length ? chosenDims : dims, notes: notes.trim() || undefined });
      toast('Website settings saved');
      setEditing(false);
      qc.invalidateQueries({ queryKey: ['website-config', id] });
    } catch (e) { toast((e as Error).message, true); }
  };

  const run = async () => {
    setRunning(true);
    try {
      const r = await post<{ audit: Json }>(`/api/v1/projects/${id}/website/audits`, {});
      setAuditId(r.audit.id);
      setPicked({});
      toast('Analysis complete');
      qc.invalidateQueries({ queryKey: ['website-audits', id] });
    } catch (e) { toast((e as Error).message, true); } finally { setRunning(false); }
  };

  const promote = async () => {
    if (!pickedIds.length) { toast('Select one or more findings first', true); return; }
    try {
      const r = await post<{ created: { key: string }[]; implementer: string }>(`/api/v1/projects/${id}/website/findings/promote`, { findingIds: pickedIds, implementer: promoteImpl || undefined });
      toast(`${r.created.length} improvement item(s) created for ${IMPL_LABEL[r.implementer] ?? r.implementer}`);
      setPicked({});
      qc.invalidateQueries({ queryKey: ['website-audit', id, selectedAudit] });
      qc.invalidateQueries({ queryKey: ['website-audits', id] });
    } catch (e) { toast((e as Error).message, true); }
  };
  const dismiss = async (fid: string) => {
    try { await post(`/api/v1/projects/${id}/website/findings/${fid}/dismiss`, {}); qc.invalidateQueries({ queryKey: ['website-audit', id, selectedAudit] }); } catch (e) { toast((e as Error).message, true); }
  };

  if (cfgQ.isLoading) return <Spinner />;

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div>
        <h2 style={{ margin: '0 0 4px' }}>Website — continuous improvement</h2>
        <p className="muted small" style={{ margin: 0, maxWidth: '80ch' }}>
          Analyse your live site on demand against the latest SEO, performance, content, accessibility and best-practice standards — and how well it showcases your offerings. Findings become improvement work items implemented by a local agent (Claude Code / Codex / Ollama via the Sanchalan MCP), the in-server coder, or SanchalanAI. You review every change (diff or PR) before it ships.
        </p>
      </div>

      {/* configuration */}
      <div className="panel stack" style={{ gap: 8 }}>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <b>Website settings</b>
          {member && !editing && <button className="btn sm" onClick={startEdit}>{cfg ? 'Edit' : 'Configure'}</button>}
        </div>
        {!editing ? (
          cfg ? (
            <div className="small stack" style={{ gap: 2 }}>
              <div><b>URL(s):</b> {(cfg.urls ?? []).map((u: string) => <a key={u} href={u} target="_blank" rel="noreferrer" style={{ marginRight: 8 }}>{u}</a>)}</div>
              <div className="muted">Default implementer: {IMPL_LABEL[cfg.defaultImplementer] ?? 'Local agent'} · Analyses: {(cfg.dimensions ?? dims).map((d: string) => DIM_LABEL[d] ?? d).join(', ')}</div>
            </div>
          ) : <p className="muted small">Not configured yet. {member ? 'Add your website URL to begin.' : 'Ask a project member to configure it.'}</p>
        ) : (
          <div className="stack" style={{ gap: 8 }}>
            <label className="field">Website URL(s) — one per line
              <textarea rows={2} value={urls} onChange={(e) => setUrls(e.target.value)} placeholder="https://www.yourcompany.com" />
            </label>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <label className="field">Default implementer
                <select value={implementer} onChange={(e) => setImplementer(e.target.value)}>{impls.map((k) => <option key={k} value={k}>{IMPL_LABEL[k] ?? k}</option>)}</select>
              </label>
            </div>
            <div className="row small" style={{ gap: 12, flexWrap: 'wrap' }}>
              {dims.map((d) => (
                <label key={d} className="row" style={{ gap: 4, alignItems: 'center' }}>
                  <input type="checkbox" checked={chosenDims.includes(d)} onChange={(e) => setChosenDims((c) => e.target.checked ? [...new Set([...c, d])] : c.filter((x) => x !== d))} /> {DIM_LABEL[d] ?? d}
                </label>
              ))}
            </div>
            <label className="field">Context for the analysis (optional)
              <textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Target audience, key products to push, regions, competitors…" />
            </label>
            <div className="row" style={{ gap: 6 }}>
              <button className="btn primary sm" onClick={saveConfig}>Save</button>
              <button className="btn ghost sm" onClick={() => setEditing(false)}>Cancel</button>
            </div>
          </div>
        )}
      </div>

      {/* run */}
      {member && cfg && (
        <div className="row" style={{ gap: 10, alignItems: 'center' }}>
          <button className="btn primary" disabled={running} onClick={run}>{running ? 'Analysing your site…' : 'Run analysis now'}</button>
          <span className="muted small">Fetches the site and files a prioritised improvement backlog. Takes ~10–30s.</span>
        </div>
      )}

      {/* latest / selected audit */}
      {selectedAudit && auditQ.data && (
        <div className="stack" style={{ gap: 10 }}>
          {auditsQ.data && auditsQ.data.items.length > 1 && (
            <label className="field" style={{ maxWidth: 360 }}>Audit
              <select value={selectedAudit} onChange={(e) => { setAuditId(e.target.value); setPicked({}); }}>
                {auditsQ.data.items.map((a) => <option key={a.id} value={a.id}>{new Date(a.created_at).toLocaleString()} · {a.findings} findings</option>)}
              </select>
            </label>
          )}
          {auditQ.data.audit.summary && <p className="small" style={{ margin: 0 }}>{auditQ.data.audit.summary}</p>}
          {auditQ.data.audit.scores && Object.keys(auditQ.data.audit.scores).length > 0 && (
            <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
              {Object.entries(auditQ.data.audit.scores as Record<string, number>).map(([k, v]) => (
                <div key={k} style={{ minWidth: 120 }}>
                  <div className="small muted">{DIM_LABEL[k] ?? k}</div>
                  <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                    <div style={{ flex: 1, height: 6, background: 'var(--surface)', borderRadius: 4, overflow: 'hidden' }}>
                      <div style={{ width: `${Math.max(0, Math.min(100, Number(v)))}%`, height: '100%', background: Number(v) >= 75 ? 'var(--good,#16a34a)' : Number(v) >= 50 ? 'var(--warn,#d97706)' : 'var(--danger,#dc2626)' }} />
                    </div>
                    <b className="small">{Math.round(Number(v))}</b>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* findings */}
          <div className="panel stack" style={{ gap: 6 }}>
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <b>Findings ({auditQ.data.findings.length})</b>
              {member && (
                <div className="row" style={{ gap: 6, alignItems: 'center' }}>
                  <select value={promoteImpl} onChange={(e) => setPromoteImpl(e.target.value)}>
                    <option value="">Implementer: default</option>
                    {impls.map((k) => <option key={k} value={k}>{IMPL_LABEL[k] ?? k}</option>)}
                  </select>
                  <button className="btn primary sm" disabled={!pickedIds.length} onClick={promote}>Create improvement items ({pickedIds.length})</button>
                </div>
              )}
            </div>
            {!auditQ.data.findings.length && <p className="muted small">No findings.</p>}
            {auditQ.data.findings.map((f) => (
              <div key={f.id} className="row" style={{ gap: 8, alignItems: 'flex-start', borderTop: '1px solid var(--border,#e5e7eb)', paddingTop: 6 }}>
                {member && <input type="checkbox" disabled={!!f.work_item_id || f.status === 'dismissed'} checked={!!picked[f.id]} onChange={(e) => setPicked((p) => ({ ...p, [f.id]: e.target.checked }))} style={{ marginTop: 3 }} />}
                <div style={{ flex: 1 }}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span className={`chip ${SEV_CLS[f.severity] ?? ''}`} style={{ fontSize: 11 }}>{f.severity}</span>
                    <span className="chip" style={{ fontSize: 11 }}>{DIM_LABEL[f.dimension] ?? f.dimension}</span>
                    <b>{f.title}</b>
                    {f.effort && <span className="muted small">· effort {f.effort}</span>}
                    {f.work_item_id && <span className="chip good" style={{ fontSize: 11 }}>planned</span>}
                    {f.status === 'dismissed' && <span className="muted small">dismissed</span>}
                  </div>
                  {f.detail && <div className="small" style={{ marginTop: 2 }}>{f.detail}</div>}
                  {f.recommendation && <div className="small muted" style={{ marginTop: 2 }}><b>Fix:</b> {f.recommendation}</div>}
                </div>
                {member && !f.work_item_id && f.status !== 'dismissed' && <button className="btn ghost sm" onClick={() => dismiss(f.id)}>Dismiss</button>}
              </div>
            ))}
          </div>
        </div>
      )}
      {selectedAudit && auditQ.isLoading && <Spinner />}
      {!selectedAudit && cfg && !running && <p className="muted small">No analysis yet. Click “Run analysis now”.</p>}

      {/* how improvements get implemented */}
      <div className="notice small" style={{ background: 'var(--surface)' }}>
        <b>How improvements get implemented</b>
        <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
          <li><b>Local agent (via MCP):</b> connect Claude Code / Codex / Ollama to this project in the <button type="button" className="link-btn" onClick={onOpenAgent}>Coding agent</button> tab, then the agent claims these improvement items and works on your repo locally.</li>
          <li><b>In-server coder / SanchalanAI:</b> open the created item in the <button type="button" className="link-btn" onClick={onOpenAgent}>Coding agent</button> / AI delivery tab and send it to the in-server coder — it pulls the repo, makes the change and opens a PR.</li>
          <li>Either way, you review the diff / PR before anything merges or deploys.</li>
        </ul>
      </div>
    </div>
  );
}
