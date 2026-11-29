import type { RecordDto } from '@synapse/shared';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Empty, ScoreRing, Spinner } from '../components/ui';
import { get } from '../lib/api';
import { useAuth } from '../lib/auth';
import { moneyShort } from '../lib/format';
import { useMeta } from '../lib/hooks';
import { LeadInsights } from '../components/LeadInsights';
import { RoleView } from '../components/RoleView';
import { ServiceInsights } from '../components/ops/ServicePanels';
import { TodayHero, TodayPanels } from '../components/TodayPanels';
import { Chart } from '../components/charts';

interface Stats {
  dealsByStage?: { stage_id: string; count: number; amount: number | null }[];
  wonThisMonth?: { count: number; amount: number | null };
  leads?: { open: number; new_7d: number; hot: number };
  hotLeads?: RecordDto[];
  tasks: { overdue: number; due_today: number; open: number };
}

export function DashboardPage() {
  const { me } = useAuth();
  const { data: meta } = useMeta();
  const { data, isLoading } = useQuery({ queryKey: ['dashboard'], queryFn: () => get<Stats>('/api/v1/dashboard') });
  const pipe = meta?.pipelines.find((p) => p.objectKey === 'deal' && p.isDefault);
  const byStage = new Map((data?.dealsByStage ?? []).map((s) => [s.stage_id, s]));
  const openStages = pipe?.stages.filter((s) => s.category === 'open') ?? [];
  const maxAmount = Math.max(1, ...openStages.map((s) => Number(byStage.get(s.id)?.amount ?? 0)));
  const weighted = openStages.reduce((sum, s) => sum + Number(byStage.get(s.id)?.amount ?? 0) * (s.probability / 100), 0);
  const hour = new Date().getHours();
  const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  if (isLoading) return <Spinner />;
  return (
    <>
      <TodayHero name={me?.user.fullName.split(' ')[0] ?? ''} />
      <TodayPanels />

      <RoleView />

      <div className="kpis">
        <Link to="/o/lead" className="panel kpi kpi-link">
          <div className="l">Open leads</div>
          <div className="v">{data?.leads?.open ?? '—'}</div>
          <div className="muted small">{data?.leads?.new_7d ?? 0} new this week</div>
        </Link>
        <Link to={`/o/lead?filter=${encodeURIComponent('[{"field":"ai_score","op":"gte","value":70}]')}`} className="panel kpi kpi-link">
          <div className="l">Hot leads (score 70+)</div>
          <div className="v" style={{ color: 'var(--accent-ink)' }}>{data?.leads?.hot ?? '—'}</div>
          <div className="muted small">Ranked by SanchalanOS AI</div>
        </Link>
        <Link to="/pipeline/deal" className="panel kpi kpi-link">
          <div className="l">Weighted pipeline</div>
          <div className="v">{data?.dealsByStage ? moneyShort(weighted) : '—'}</div>
          <div className="muted small">Amount × stage probability</div>
        </Link>
        <Link to="/pipeline/deal" className="panel kpi kpi-link">
          <div className="l">Won this month</div>
          <div className="v">{data?.wonThisMonth?.amount != null ? moneyShort(data.wonThisMonth.amount) : '—'}</div>
          <div className="muted small">{data?.wonThisMonth?.count ?? 0} deals closed</div>
        </Link>
      </div>

      <div className="two-col">
        <section className="panel">
          <div className="panel-head">
            <h2>Pipeline by stage</h2>
            <Link to="/pipeline/deal" className="small">
              Open board
            </Link>
          </div>
          <div className="panel-body">
            {openStages.length === 0 ? (
              <Empty title="No deal pipeline yet" />
            ) : (
              <Chart
                id="home-pipeline"
                initial="hbar"
                fmt={(n) => moneyShort(n)}
                data={{ categories: openStages.map((st) => st.label), series: [{ label: 'Pipeline', values: openStages.map((st) => Number(byStage.get(st.id)?.amount ?? 0)) }] }}
              />
            )}
          </div>
        </section>
        <section className="panel">
          <div className="panel-head">
            <h2>Call these leads first</h2>
          </div>
          {data?.hotLeads?.length ? (
            <table className="data">
              <tbody>
                {data.hotLeads.map((l) => (
                  <tr key={l.id}>
                    <td style={{ width: 44 }}>
                      <ScoreRing value={l.ai_score as number} />
                    </td>
                    <td>
                      <Link to={`/o/lead/${l.id}`}>{l.title}</Link>
                      <div className="muted small">{String(l.company ?? l.source ?? '')}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty title="No scored leads yet">New leads are scored automatically within a few seconds of being created.</Empty>
          )}
        </section>
      </div>
      {meta?.objects.some((o) => o.key === 'ticket') && <ServiceInsights />}
      {meta?.objects.some((o) => o.key === 'lead') && <LeadInsights />}
    </>
  );
}
