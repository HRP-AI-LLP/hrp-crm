/**
 * Code reviews: submissions developers pushed to SanchalanOS (not GitHub). Each shows the AI review
 * against the board item; a reviewer with the approve capability can request changes, reject, or
 * approve — on approval SanchalanOS creates the branch/commit/PR on GitHub (and merges if the
 * project's auto-merge is on). Nothing reaches GitHub until a human approves.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRealtime } from '../../lib/realtime';
import { useState } from 'react';
import { get, post, put } from '../../lib/api';
import { useToast } from '../ui';

type Json = Record<string, any>;
const STATUS: Record<string, { label: string; cls: string }> = {
  in_review: { label: 'Awaiting review', cls: 'warn' },
  changes_requested: { label: 'Changes requested', cls: 'bad' },
  approved: { label: 'Approved', cls: 'good' },
  applied: { label: 'Pushed', cls: 'good' },
  rejected: { label: 'Rejected', cls: '' },
  failed: { label: 'Apply failed', cls: 'bad' },
};
const VERDICT: Record<string, string> = { pass: '✅ passes review', changes: '⚠️ needs changes', fail: '❌ off-track' };

export function CodeReviews({ id }: { id: string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const settings = useQuery({ queryKey: ['code-settings', id], queryFn: () => get<{ autoMerge: boolean; canApprove: boolean; canSubmit: boolean }>(`/api/v1/projects/${id}/code/settings`), retry: false });
  const subs = useQuery({ queryKey: ['code-subs', id], queryFn: () => get<{ items: Json[] }>(`/api/v1/projects/${id}/code/submissions`), retry: false });
  const [open, setOpen] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const detail = useQuery({ enabled: !!open, queryKey: ['code-sub', id, open], queryFn: () => get<Json>(`/api/v1/projects/${id}/code/submissions/${open}`) });
  const refresh = () => { qc.invalidateQueries({ queryKey: ['code-subs', id] }); if (open) qc.invalidateQueries({ queryKey: ['code-sub', id, open] }); };
  useRealtime(id, (t) => { if (t === 'code') refresh(); });

  const canApprove = !!settings.data?.canApprove;
  const canSubmit = !!settings.data?.canSubmit;
  const autofix = async (sid: string) => {
    setBusy(true);
    try { const r = await post<Json>(`/api/v1/projects/${id}/code/submissions/${sid}/autofix`, {}); toast(`Auto-fix submitted (${r.verdict})`); refresh(); }
    catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const review = async (sid: string, decision: 'approve' | 'changes' | 'reject') => {
    if (decision !== 'approve' && !note.trim()) { toast('Add a note telling the developer what to change', true); return; }
    setBusy(true);
    try {
      const r = await post<Json>(`/api/v1/projects/${id}/code/submissions/${sid}/review`, { decision, note: note.trim() || undefined });
      toast(decision === 'approve' ? (r.merged ? 'Approved and merged to GitHub' : r.prUrl ? 'Approved — PR opened on GitHub' : 'Approved') : decision === 'reject' ? 'Rejected' : 'Changes requested');
      setNote('');
      refresh();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  if (settings.isError) return null; // not a code project / no access
  const items = subs.data?.items ?? [];
  return (
    <div className="panel stack" style={{ gap: 8 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <b>Code reviews</b>
        {canApprove && settings.data && (
          <label className="row small" style={{ gap: 6, alignItems: 'center' }}>
            <input type="checkbox" checked={settings.data.autoMerge} onChange={async (e) => { try { await put(`/api/v1/projects/${id}/code/settings`, { autoMerge: e.target.checked }); qc.invalidateQueries({ queryKey: ['code-settings', id] }); } catch (err) { toast((err as Error).message, true); } }} /> Auto-merge on approval
          </label>
        )}
      </div>
      <p className="muted small" style={{ margin: 0 }}>Developers submit changes here (via the MCP <code>submit_changes</code> or the CLI); nothing reaches GitHub until a reviewer approves. {settings.data?.canSubmit ? 'Your role can submit changes.' : ''}</p>
      {!items.length && <p className="muted small">No submissions yet.</p>}
      {items.map((s) => (
        <div key={s.id} className="stack" style={{ gap: 4, borderTop: '1px solid var(--border,#e5e7eb)', paddingTop: 6 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <span className={`chip ${STATUS[s.status]?.cls ?? ''}`} style={{ fontSize: 11 }}>{STATUS[s.status]?.label ?? s.status}</span>
            <b>{s.title}</b>
            {s.task_number && <span className="small muted">#{s.task_number} {s.item_name}</span>}
            <span className="small muted">· {s.submitter} · {s.file_count} file(s)</span>
            {s.ai_verdict && <span className="small">{VERDICT[s.ai_verdict] ?? s.ai_verdict}</span>}
            {s.pr_url && <a className="small" href={s.pr_url} target="_blank" rel="noreferrer">PR ↗</a>}
            <button type="button" className="link-btn small" onClick={() => { setOpen(open === s.id ? null : s.id); setNote(''); }}>{open === s.id ? 'Hide' : 'Details'}</button>
            {s.status === 'changes_requested' && (canApprove || canSubmit) && <button type="button" className="link-btn small" disabled={busy} onClick={() => autofix(s.id)}>Auto-fix with AI</button>}
          </div>
          {open === s.id && detail.data && (
            <div className="stack small" style={{ gap: 6, paddingLeft: 8 }}>
              {detail.data.message && <div>{detail.data.message}</div>}
              {detail.data.ai_review?.summary && <div className="muted"><b>AI review:</b> {detail.data.ai_review.summary}</div>}
              {Array.isArray(detail.data.ai_review?.gaps) && detail.data.ai_review.gaps.length > 0 && (
                <ul style={{ margin: 0, paddingLeft: 18 }}>
                  {detail.data.ai_review.gaps.map((g: Json, i: number) => <li key={i}><b>{g.severity}:</b> {g.note}{g.path ? ` (${g.path})` : ''}</li>)}
                </ul>
              )}
              <div className="muted">Changed files: {(detail.data.files as Json[] ?? []).map((f) => `${f.deleted ? '− ' : ''}${f.path}`).join(', ')}</div>
              {detail.data.review_note && <div className="muted"><b>Reviewer note:</b> {detail.data.review_note}</div>}
              {canApprove && ['in_review', 'changes_requested'].includes(s.status) && (
                <div className="stack" style={{ gap: 6 }}>
                  <textarea rows={2} placeholder="Note to the developer (required to request changes or reject)" value={note} onChange={(e) => setNote(e.target.value)} />
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn sm primary" disabled={busy} onClick={() => review(s.id, 'approve')}>Approve &amp; push</button>
                    <button className="btn sm" disabled={busy} onClick={() => review(s.id, 'changes')}>Request changes</button>
                    <button className="btn ghost sm" disabled={busy} onClick={() => review(s.id, 'reject')}>Reject</button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
