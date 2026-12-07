/**
 * Client Q&A: questions, feedback and support requests the client raised in their portal. Staff read
 * them here and reply; the reply shows up in the client's portal. The client side lives in
 * CustomerPortal.tsx; the data is project_queries.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { get, patch, post } from '../../lib/api';
import { date } from '../../lib/format';
import { Empty, Spinner, useToast } from '../ui';

type Q = {
  id: string; kind: string; subject: string; body: string | null; rating: number | null; status: string;
  answer: string | null; answered_at: string | null; answered_by: string | null;
  raised_by: string | null; raised_by_email: string | null; created_at: string;
};
const KIND: Record<string, string> = { query: 'Question', feedback: 'Feedback', support: 'Support' };

export function ClientQA({ id, member }: { id: string; member: boolean }) {
  const { data, refetch } = useQuery({ queryKey: ['client-queries', id], queryFn: () => get<{ items: Q[]; canAnswer: boolean }>(`/api/v1/projects/${id}/client-queries`) });
  if (!data) return <Spinner />;
  const canAnswer = member && data.canAnswer;
  if (!data.items.length) return <Empty title="No client questions yet">When a client posts a question, feedback or a support request in their portal, it shows up here for you to answer.</Empty>;
  return (
    <div className="stack" style={{ gap: 12 }}>
      {data.items.map((q) => <QItem key={q.id} q={q} id={id} canAnswer={canAnswer} onChanged={refetch} />)}
    </div>
  );
}

function QItem({ q, id, canAnswer, onChanged }: { q: Q; id: string; canAnswer: boolean; onChanged: () => void }) {
  const toast = useToast();
  const [answer, setAnswer] = useState(q.answer ?? '');
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    try { await fn(); toast(msg); onChanged(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const tone = q.status === 'answered' ? 'good' : q.status === 'closed' ? '' : 'info';
  return (
    <div className="panel" style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <b style={{ flex: 1 }}>{q.subject}</b>
        <span className="chip">{KIND[q.kind] ?? q.kind}</span>
        {q.rating ? <span className="chip">{'★'.repeat(q.rating)}{'☆'.repeat(5 - q.rating)}</span> : null}
        <span className={`chip ${tone}`}>{q.status}</span>
      </div>
      <div className="small muted">{q.raised_by ?? q.raised_by_email ?? 'Client'} · {date(q.created_at)}</div>
      {q.body && <div style={{ whiteSpace: 'pre-wrap' }}>{q.body}</div>}
      {q.answer && (
        <div style={{ background: 'var(--bg-2, #eef2f7)', borderRadius: 8, padding: '8px 10px' }}>
          <div className="small muted">Replied{q.answered_by ? ` by ${q.answered_by}` : ''}{q.answered_at ? ` · ${date(q.answered_at)}` : ''}</div>
          <div style={{ whiteSpace: 'pre-wrap' }}>{q.answer}</div>
        </div>
      )}
      {canAnswer && (
        <div className="stack" style={{ gap: 6 }}>
          <textarea rows={2} value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Write a reply to the client…" />
          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary" disabled={busy || !answer.trim()} onClick={() => run(() => post(`/api/v1/projects/${id}/client-queries/${q.id}/answer`, { answer: answer.trim() }), 'Reply sent')}>{q.answer ? 'Update reply' : 'Reply'}</button>
            {q.status !== 'closed' && <button className="btn ghost" disabled={busy} onClick={() => run(() => patch(`/api/v1/projects/${id}/client-queries/${q.id}/status`, { status: 'closed' }), 'Closed')}>Close</button>}
            {q.status === 'closed' && <button className="btn ghost" disabled={busy} onClick={() => run(() => patch(`/api/v1/projects/${id}/client-queries/${q.id}/status`, { status: 'open' }), 'Reopened')}>Reopen</button>}
          </div>
        </div>
      )}
    </div>
  );
}
