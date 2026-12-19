/**
 * Delivery analytics (DORA + review health) for a project, computed from the data SanchalanOS
 * already captures: pipeline_runs (deploys), code_submissions (changes, review, apply) and work
 * items. Read-only. Window defaults to 90 days.
 *   · Deployment frequency — successful pipeline runs over the window
 *   · Lead time for changes — submission created → applied (merged), median
 *   · Change-failure rate — failed runs / finished runs
 *   · MTTR — median time from a failed run to the next successful run (same environment)
 * plus review turnaround, AI-gate pass rate and weekly throughput for charts.
 */
import { badRequest } from '../lib/errors';
import type { RecordCtx } from './records';
import { projectAccess } from './projects';

export async function deliveryMetrics(ctx: RecordCtx, projectId: string, days = 90) {
  await projectAccess(ctx, projectId, 'view');
  const d = Math.max(7, Math.min(365, days));
  const p = [ctx.tenantId, projectId, d] as const;

  const runs = await ctx.tx.query<{ id: string; environment: string | null; status: string; created_at: string; finished_at: string | null }>(
    `select id, environment, status, created_at, finished_at from pipeline_runs where tenant_id = $1 and project_id = $2 and created_at > now() - make_interval(days => $3) order by created_at`,
    p as unknown as unknown[],
  );
  const deploys = runs.filter((r) => r.status === 'success').length;
  const finished = runs.filter((r) => ['success', 'failed'].includes(r.status)).length;
  const failed = runs.filter((r) => r.status === 'failed').length;
  const changeFailRate = finished ? Math.round((failed / finished) * 100) : 0;

  // MTTR: for each environment, pair each failure with the next success
  const byEnv = new Map<string, { status: string; at: number }[]>();
  for (const r of runs) {
    const k = r.environment ?? '_';
    if (!byEnv.has(k)) byEnv.set(k, []);
    byEnv.get(k)!.push({ status: r.status, at: Date.parse(r.finished_at ?? r.created_at) });
  }
  const recoveries: number[] = [];
  for (const list of byEnv.values()) {
    for (let i = 0; i < list.length; i++) {
      if (list[i]!.status !== 'failed') continue;
      const next = list.slice(i + 1).find((x) => x.status === 'success');
      if (next) recoveries.push((next.at - list[i]!.at) / 3_600_000);
    }
  }
  const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]! : null);
  const mttrHours = median(recoveries);

  const lead = await ctx.tx.one<{ hours: number | null; applied: number }>(
    `select percentile_cont(0.5) within group (order by extract(epoch from (applied_at - created_at)) / 3600.0) as hours,
            count(*)::int as applied
       from code_submissions where tenant_id = $1 and project_id = $2 and status = 'applied' and applied_at > now() - make_interval(days => $3)`,
    p as unknown as unknown[],
  );
  const reviewT = await ctx.tx.one<{ hours: number | null }>(
    `select percentile_cont(0.5) within group (order by extract(epoch from (reviewed_at - created_at)) / 3600.0) as hours
       from code_submissions where tenant_id = $1 and project_id = $2 and reviewed_at is not null and created_at > now() - make_interval(days => $3)`,
    p as unknown as unknown[],
  );
  const subs = await ctx.tx.one<{ total: number; passed: number; applied: number; rejected: number; changes: number }>(
    `select count(*)::int as total,
            count(*) filter (where ai_verdict = 'pass')::int as passed,
            count(*) filter (where status = 'applied')::int as applied,
            count(*) filter (where status = 'rejected')::int as rejected,
            count(*) filter (where status = 'changes_requested')::int as changes
       from code_submissions where tenant_id = $1 and project_id = $2 and created_at > now() - make_interval(days => $3)`,
    p as unknown as unknown[],
  );
  const done = await ctx.tx.one<{ n: number }>(
    `select count(*)::int as n from project_tasks where tenant_id = $1 and project_id = $2 and status = 'done' and completed_at > now() - make_interval(days => $3)`,
    p as unknown as unknown[],
  );

  // weekly series for charts
  const weekly = await ctx.tx.query<{ wk: string; deploys: number; subs: number }>(
    `with weeks as (select generate_series(date_trunc('week', now()) - make_interval(days => $3), date_trunc('week', now()), interval '1 week') as wk)
     select to_char(w.wk, 'YYYY-MM-DD') as wk,
            (select count(*) from pipeline_runs r where r.tenant_id = $1 and r.project_id = $2 and r.status = 'success' and date_trunc('week', r.created_at) = w.wk)::int as deploys,
            (select count(*) from code_submissions s where s.tenant_id = $1 and s.project_id = $2 and date_trunc('week', s.created_at) = w.wk)::int as subs
       from weeks w order by w.wk`,
    p as unknown as unknown[],
  );

  const perWeek = deploys / (d / 7);
  const rating = (name: 'freq' | 'lead' | 'cfr' | 'mttr'): 'elite' | 'high' | 'medium' | 'low' => {
    if (name === 'freq') return perWeek >= 7 ? 'elite' : perWeek >= 1 ? 'high' : perWeek >= 0.25 ? 'medium' : 'low';
    if (name === 'lead') { const h = lead?.hours ?? null; return h === null ? 'low' : h <= 24 ? 'elite' : h <= 168 ? 'high' : h <= 720 ? 'medium' : 'low'; }
    if (name === 'cfr') return changeFailRate <= 15 ? 'elite' : changeFailRate <= 30 ? 'high' : changeFailRate <= 45 ? 'medium' : 'low';
    const m = mttrHours ?? null; return m === null ? 'medium' : m <= 1 ? 'elite' : m <= 24 ? 'high' : m <= 168 ? 'medium' : 'low';
  };

  return {
    windowDays: d,
    dora: {
      deploymentFrequency: { total: deploys, perWeek: Math.round(perWeek * 10) / 10, rating: rating('freq') },
      leadTimeHours: { median: lead?.hours ? Math.round(lead.hours * 10) / 10 : null, applied: lead?.applied ?? 0, rating: rating('lead') },
      changeFailureRate: { pct: changeFailRate, failed, finished, rating: rating('cfr') },
      mttrHours: { median: mttrHours ? Math.round(mttrHours * 10) / 10 : null, recoveries: recoveries.length, rating: rating('mttr') },
    },
    review: {
      turnaroundHours: reviewT?.hours ? Math.round(reviewT.hours * 10) / 10 : null,
      submissions: subs?.total ?? 0,
      gatePassRate: subs?.total ? Math.round(((subs.passed ?? 0) / subs.total) * 100) : 0,
      applied: subs?.applied ?? 0,
      rejected: subs?.rejected ?? 0,
      changesRequested: subs?.changes ?? 0,
    },
    throughput: { itemsDone: done?.n ?? 0 },
    weekly,
  };
}

export function metricsWindow(q: string | undefined): number {
  const n = Number(q);
  if (!Number.isFinite(n)) return 90;
  if (n < 7 || n > 365) throw badRequest('days must be between 7 and 365');
  return n;
}
