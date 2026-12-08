/**
 * The project requirements register — the deduplicated, traceable source of truth the AI-delivery
 * agents build from. Each row traces back to the call that raised it (and how many times), with its
 * priority and lifecycle status. Requirements accrue automatically when calls are analysed; here they
 * can be confirmed, re-prioritised, dropped, marked delivered, or added by hand.
 */
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { get, patch, post } from '../../lib/api';
import { useToast } from '../ui';

type Req = {
  id: string;
  ref: string | null;
  text: string;
  area: string | null;
  priority: 'must' | 'should' | 'could';
  status: 'open' | 'confirmed' | 'changed' | 'dropped' | 'delivered';
  seen_count: number;
  source_kind: string | null;
  source_event_id: string | null;
  source_call: string | null;
  source_call_at: string | null;
  last_seen_at: string;
};

const PRIO_CHIP: Record<string, string> = { must: 'bad', should: 'warn', could: 'info' };
const STATUS_CHIP: Record<string, string> = { open: '', confirmed: 'ok', changed: 'warn', dropped: 'muted', delivered: 'ok' };
const STATUSES = ['open', 'confirmed', 'changed', 'delivered', 'dropped'] as const;
const PRIORITIES = ['must', 'should', 'could'] as const;

export function Requirements({ id, member = true }: { id: string; member?: boolean }) {
  const toast = useToast();
  const { data, isLoading, refetch } = useQuery({ queryKey: ['project', id, 'requirements'], queryFn: () => get<{ requirements: Req[] }>(`/api/v1/projects/${id}/requirements`) });
  const [adding, setAdding] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const [draft, setDraft] = useState<{ text: string; priority: 'must' | 'should' | 'could'; area: string }>({ text: '', priority: 'should', area: '' });
  const reqs = data?.requirements ?? [];
  const counts = useMemo(() => {
    const live = reqs.filter((r) => r.status !== 'dropped');
    return { total: live.length, must: live.filter((r) => r.priority === 'must').length, delivered: reqs.filter((r) => r.status === 'delivered').length };
  }, [reqs]);

  const save = async (rid: string, body: Partial<Pick<Req, 'status' | 'priority'>>) => {
    try {
      await patch(`/api/v1/requirements/${rid}`, body);
      refetch();
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const add = async () => {
    if (draft.text.trim().length < 4) return;
    try {
      await post(`/api/v1/projects/${id}/requirements`, { text: draft.text.trim(), priority: draft.priority, area: draft.area.trim() || null });
      setDraft({ text: '', priority: 'should', area: '' });
      setAdding(false);
      refetch();
      toast('Requirement added');
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  const rebuild = async () => {
    setRebuilding(true);
    try {
      const r = await post<{ calls: number; documents: number; requirementsAdded: number }>(`/api/v1/projects/${id}/reindex-knowledge`, {});
      refetch();
      toast(`Indexed ${r.calls} call(s) & ${r.documents} document(s); ${r.requirementsAdded} new requirement(s)`);
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setRebuilding(false);
    }
  };

  if (isLoading) return <p className="muted small" style={{ padding: 16 }}>Loading…</p>;
  return (
    <div>
      <div className="spread" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
        <div>
          <h2 style={{ margin: 0 }}>Requirements register</h2>
          <p className="small muted" style={{ margin: '4px 0 0', maxWidth: 680 }}>
            The deduplicated source of truth, built automatically from analysed calls. The AI-delivery agents treat this as the brief — every document, backlog item and test must trace to it.
          </p>
        </div>
        {member && (
          <div className="row" style={{ gap: 8 }}>
            <button className="btn sm ghost" disabled={rebuilding} onClick={rebuild} title="Index existing calls & documents and populate the register from past call analyses">
              {rebuilding ? 'Rebuilding…' : 'Rebuild from calls & docs'}
            </button>
            <button className="btn sm" onClick={() => setAdding((v) => !v)}>
              {adding ? 'Cancel' : '+ Add requirement'}
            </button>
          </div>
        )}
      </div>

      <div className="row" style={{ gap: 16, marginBottom: 12, flexWrap: 'wrap' }}>
        <span className="small muted">{counts.total} live</span>
        <span className="small muted">{counts.must} must-have</span>
        <span className="small muted">{counts.delivered} delivered</span>
      </div>

      {adding && (
        <div className="panel" style={{ padding: 12, marginBottom: 12 }}>
          <textarea rows={2} placeholder="Describe the requirement (specific and testable)" value={draft.text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} style={{ width: '100%' }} />
          <div className="row" style={{ gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <select value={draft.priority} onChange={(e) => setDraft({ ...draft, priority: e.target.value as 'must' | 'should' | 'could' })}>
              {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
            <input placeholder="area (optional)" value={draft.area} onChange={(e) => setDraft({ ...draft, area: e.target.value })} />
            <button className="btn sm primary" onClick={add} disabled={draft.text.trim().length < 4}>Add</button>
          </div>
        </div>
      )}

      {!reqs.length ? (
        <p className="muted small" style={{ padding: '14px 0' }}>No requirements yet. They appear automatically when you analyse a project call, or add one by hand.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 70 }}>Ref</th>
                <th>Requirement</th>
                <th style={{ width: 110 }}>Priority</th>
                <th style={{ width: 120 }}>Status</th>
                <th style={{ width: 200 }}>Source</th>
              </tr>
            </thead>
            <tbody>
              {reqs.map((r) => (
                <tr key={r.id} style={{ opacity: r.status === 'dropped' ? 0.5 : 1 }}>
                  <td className="small muted">{r.ref ?? '—'}</td>
                  <td>
                    {r.text}
                    {r.area ? <span className="chip" style={{ marginLeft: 6 }}>{r.area}</span> : null}
                  </td>
                  <td>
                    {member ? (
                      <select className="bare" value={r.priority} onChange={(e) => save(r.id, { priority: e.target.value as Req['priority'] })}>
                        {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                      </select>
                    ) : (
                      <span className={`chip ${PRIO_CHIP[r.priority]}`}>{r.priority}</span>
                    )}
                  </td>
                  <td>
                    {member ? (
                      <select className="bare" value={r.status} onChange={(e) => save(r.id, { status: e.target.value as Req['status'] })}>
                        {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                    ) : (
                      <span className={`chip ${STATUS_CHIP[r.status]}`}>{r.status}</span>
                    )}
                  </td>
                  <td className="small muted">
                    {r.source_kind === 'manual' ? (
                      'added by hand'
                    ) : r.source_event_id ? (
                      <Link to={`/projects/${id}?s_project=calls&call=${r.source_event_id}`}>{r.source_call ?? 'call'}</Link>
                    ) : (
                      '—'
                    )}
                    {r.seen_count > 1 ? ` · raised ${r.seen_count}×` : ''}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
