/**
 * Delivery analytics dashboard: the four DORA metrics (deployment frequency, lead time for changes,
 * change-failure rate, MTTR) with elite/high/medium/low ratings, plus review health and weekly
 * throughput — all computed from the project's pipeline runs and code submissions.
 */
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { get } from '../../lib/api';
import { Spinner } from '../ui';

type Json = Record<string, any>;
const RATING_CLS: Record<string, string> = { elite: 'good', high: 'info', medium: 'warn', low: 'bad' };
const fmtH = (h: number | null) => (h === null ? '—' : h < 1 ? `${Math.round(h * 60)} min` : h < 48 ? `${h} h` : `${Math.round(h / 24)} d`);

function Card({ title, value, sub, rating }: { title: string; value: string; sub?: string; rating?: string }) {
  return (
    <div className="panel stack" style={{ gap: 2, minWidth: 180, flex: 1 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="small muted">{title}</span>
        {rating && <span className={`chip ${RATING_CLS[rating] ?? ''}`} style={{ fontSize: 10, textTransform: 'uppercase' }}>{rating}</span>}
      </div>
      <div style={{ fontSize: 24, fontWeight: 700 }}>{value}</div>
      {sub && <div className="small muted">{sub}</div>}
    </div>
  );
}

export function DeliveryMetrics({ id }: { id: string }) {
  const [days, setDays] = useState(90);
  const q = useQuery({ queryKey: ['delivery', id, days], queryFn: () => get<Json>(`/api/v1/projects/${id}/delivery/metrics?days=${days}`), retry: false });
  if (q.isLoading) return <Spinner />;
  if (q.isError || !q.data) return <p className="muted small">No delivery data yet — metrics appear once there are pipeline runs and code submissions.</p>;
  const m = q.data;
  const maxWk = Math.max(1, ...(m.weekly as Json[]).map((w) => Math.max(w.deploys, w.subs)));

  return (
    <div className="stack" style={{ gap: 16 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <div>
          <h2 style={{ margin: '0 0 2px' }}>Delivery analytics</h2>
          <p className="muted small" style={{ margin: 0 }}>DORA metrics and review health from this project's pipelines and code submissions.</p>
        </div>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={30}>Last 30 days</option>
          <option value={90}>Last 90 days</option>
          <option value={180}>Last 180 days</option>
        </select>
      </div>

      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <Card title="Deployment frequency" value={`${m.dora.deploymentFrequency.perWeek}/wk`} sub={`${m.dora.deploymentFrequency.total} in ${m.windowDays}d`} rating={m.dora.deploymentFrequency.rating} />
        <Card title="Lead time for changes" value={fmtH(m.dora.leadTimeHours.median)} sub={`${m.dora.leadTimeHours.applied} merged`} rating={m.dora.leadTimeHours.rating} />
        <Card title="Change-failure rate" value={`${m.dora.changeFailureRate.pct}%`} sub={`${m.dora.changeFailureRate.failed}/${m.dora.changeFailureRate.finished} runs`} rating={m.dora.changeFailureRate.rating} />
        <Card title="Time to restore (MTTR)" value={fmtH(m.dora.mttrHours.median)} sub={`${m.dora.mttrHours.recoveries} recoveries`} rating={m.dora.mttrHours.rating} />
      </div>

      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <Card title="Review turnaround" value={fmtH(m.review.turnaroundHours)} sub={`${m.review.submissions} submissions`} />
        <Card title="AI gate pass rate" value={`${m.review.gatePassRate}%`} sub={`${m.review.applied} pushed · ${m.review.changesRequested} sent back · ${m.review.rejected} rejected`} />
        <Card title="Items completed" value={String(m.throughput.itemsDone)} sub={`in ${m.windowDays}d`} />
      </div>

      <div className="panel stack" style={{ gap: 6 }}>
        <b className="small">Weekly deploys &amp; submissions</b>
        <div className="row" style={{ gap: 6, alignItems: 'flex-end', height: 120, overflowX: 'auto' }}>
          {(m.weekly as Json[]).map((w) => (
            <div key={w.wk} className="stack" style={{ gap: 2, alignItems: 'center', minWidth: 26 }}>
              <div className="row" style={{ gap: 2, alignItems: 'flex-end', height: 90 }}>
                <div title={`${w.deploys} deploys`} style={{ width: 9, height: `${(w.deploys / maxWk) * 90}px`, background: 'var(--good,#16a34a)', borderRadius: 2 }} />
                <div title={`${w.subs} submissions`} style={{ width: 9, height: `${(w.subs / maxWk) * 90}px`, background: 'var(--info,#2563eb)', borderRadius: 2 }} />
              </div>
              <span className="muted" style={{ fontSize: 9 }}>{String(w.wk).slice(5)}</span>
            </div>
          ))}
        </div>
        <div className="row small muted" style={{ gap: 12 }}>
          <span><span style={{ display: 'inline-block', width: 8, height: 8, background: 'var(--good,#16a34a)', borderRadius: 2 }} /> deploys</span>
          <span><span style={{ display: 'inline-block', width: 8, height: 8, background: 'var(--info,#2563eb)', borderRadius: 2 }} /> submissions</span>
        </div>
      </div>
    </div>
  );
}
