/**
 * CI/CD pipelines (Jenkins-style). Named deploy environments plus pipeline runs whose stages
 * (build → test → scan → review → deploy, configurable per project) carry a status and log. Stages
 * report in via updateStage (from CI, the agent, or the UI); SanchalanOS shows the pipeline on any
 * deploy. Execution happens wherever the build runs — this records and visualises it.
 */
import { z } from 'zod';
import { badRequest, notFound } from '../lib/errors';
import type { RecordCtx } from './records';
import { projectAccess } from './projects';

export const DEFAULT_STAGES = ['Build', 'Test', 'Scan', 'Review', 'Deploy'];
type StageStatus = 'pending' | 'running' | 'success' | 'failed' | 'skipped';
interface Stage { name: string; status: StageStatus; startedAt?: string; finishedAt?: string; log?: string }

export async function getConfig(ctx: RecordCtx, projectId: string): Promise<{ stages: string[] }> {
  const r = await ctx.tx.one<{ stages: string[] | null }>(`select custom->'pipelineStages' as stages from projects where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId]);
  return { stages: Array.isArray(r?.stages) && r!.stages!.length ? r!.stages! : DEFAULT_STAGES };
}

export const configSchema = z.object({ stages: z.array(z.string().trim().min(1).max(40)).min(1).max(12) });
export async function setConfig(ctx: RecordCtx, projectId: string, input: z.infer<typeof configSchema>) {
  await projectAccess(ctx, projectId, 'manage');
  await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{pipelineStages}', $3::jsonb), updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, JSON.stringify(input.stages)]);
  return input;
}

// ───────────────────────── environments ─────────────────────────

export const envSchema = z.object({ key: z.string().trim().regex(/^[a-z][a-z0-9_-]{0,39}$/), name: z.string().trim().min(1).max(60), url: z.string().trim().max(300).nullish(), protected: z.boolean().optional(), position: z.number().int().optional() });

export async function listEnvironments(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  return ctx.tx.query(`select id, key, name, url, protected, position from deploy_environments where tenant_id = $1 and project_id = $2 order by position, name`, [ctx.tenantId, projectId]);
}

export async function saveEnvironment(ctx: RecordCtx, projectId: string, id: string | null, input: z.infer<typeof envSchema>) {
  await projectAccess(ctx, projectId, 'manage');
  if (id) {
    const r = await ctx.tx.one(`update deploy_environments set key = $4, name = $5, url = $6, protected = $7, position = coalesce($8, position) where tenant_id = $1 and project_id = $2 and id = $3 returning id`, [ctx.tenantId, projectId, id, input.key, input.name, input.url ?? null, input.protected ?? false, input.position ?? null]);
    if (!r) throw notFound('Environment not found');
    return r;
  }
  return ctx.tx.one(`insert into deploy_environments (tenant_id, project_id, key, name, url, protected, position) values ($1,$2,$3,$4,$5,$6,$7) returning id`, [ctx.tenantId, projectId, input.key, input.name, input.url ?? null, input.protected ?? false, input.position ?? 100]);
}

export async function deleteEnvironment(ctx: RecordCtx, projectId: string, id: string) {
  await projectAccess(ctx, projectId, 'manage');
  const r = await ctx.tx.query(`delete from deploy_environments where tenant_id = $1 and project_id = $2 and id = $3 returning id`, [ctx.tenantId, projectId, id]);
  if (!r.length) throw notFound('Environment not found');
  return { ok: true };
}

// ───────────────────────── runs ─────────────────────────

export const startSchema = z.object({ environment: z.string().trim().max(40).nullish(), ref: z.string().trim().max(200).nullish(), commitSha: z.string().trim().max(60).nullish(), trigger: z.enum(['manual', 'submission', 'deploy', 'schedule']).optional(), stages: z.array(z.string().trim().min(1).max(40)).max(12).optional() });

export async function startRun(ctx: RecordCtx, projectId: string, input: z.infer<typeof startSchema>) {
  await projectAccess(ctx, projectId, 'member');
  const names = input.stages && input.stages.length ? input.stages : (await getConfig(ctx, projectId)).stages;
  const stages: Stage[] = names.map((name, i) => ({ name, status: i === 0 ? 'running' : 'pending', ...(i === 0 ? { startedAt: new Date().toISOString() } : {}) }));
  const r = await ctx.tx.one<{ id: string }>(
    `insert into pipeline_runs (tenant_id, project_id, environment, trigger, ref, commit_sha, status, stages) values ($1,$2,$3,$4,$5,$6,'running',$7) returning id`,
    [ctx.tenantId, projectId, input.environment ?? null, input.trigger ?? 'manual', input.ref ?? null, input.commitSha ?? null, JSON.stringify(stages)],
  );
  await ctx.tx.query(`insert into audit_logs (tenant_id, actor_id, action, object_key, record_id, changes) values ($1,$2,'pipeline_started','pipeline_run',$3,$4)`, [ctx.tenantId, ctx.principal.user.id, r!.id, JSON.stringify({ environment: input.environment ?? null, trigger: input.trigger ?? 'manual' })]);
  return getRun(ctx, projectId, r!.id);
}

export const stageSchema = z.object({ stage: z.string().trim().min(1).max(40), status: z.enum(['running', 'success', 'failed', 'skipped']), log: z.string().max(20_000).nullish() });

export async function updateStage(ctx: RecordCtx, projectId: string, runId: string, input: z.infer<typeof stageSchema>) {
  await projectAccess(ctx, projectId, 'member');
  const run = await ctx.tx.one<{ stages: Stage[]; status: string }>(`select stages, status from pipeline_runs where tenant_id = $1 and project_id = $2 and id = $3 for update`, [ctx.tenantId, projectId, runId]);
  if (!run) throw notFound('Pipeline run not found');
  const stages = run.stages;
  const idx = stages.findIndex((s) => s.name.toLowerCase() === input.stage.toLowerCase());
  if (idx < 0) throw badRequest(`This pipeline has no stage "${input.stage}".`);
  const now = new Date().toISOString();
  const st = stages[idx]!;
  st.status = input.status;
  if (input.status === 'running' && !st.startedAt) st.startedAt = now;
  if (['success', 'failed', 'skipped'].includes(input.status)) st.finishedAt = now;
  if (input.log) st.log = (st.log ? st.log + '\n' : '') + input.log;
  // advance: when a stage succeeds/skips, start the next pending one
  if ((input.status === 'success' || input.status === 'skipped') && stages[idx + 1] && stages[idx + 1]!.status === 'pending') {
    stages[idx + 1]!.status = 'running';
    stages[idx + 1]!.startedAt = now;
  }
  const anyFailed = stages.some((s) => s.status === 'failed');
  const allDone = stages.every((s) => ['success', 'failed', 'skipped'].includes(s.status));
  const status = anyFailed ? 'failed' : allDone ? 'success' : 'running';
  await ctx.tx.query(`update pipeline_runs set stages = $4, status = $5, finished_at = case when $5 in ('success','failed','cancelled') then now() else finished_at end where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, runId, JSON.stringify(stages), status]);
  return getRun(ctx, projectId, runId);
}

export async function cancelRun(ctx: RecordCtx, projectId: string, runId: string) {
  await projectAccess(ctx, projectId, 'member');
  const r = await ctx.tx.query(`update pipeline_runs set status = 'cancelled', finished_at = now() where tenant_id = $1 and project_id = $2 and id = $3 and status = 'running' returning id`, [ctx.tenantId, projectId, runId]);
  if (!r.length) throw notFound('Run not found or already finished');
  return { ok: true };
}

export async function listRuns(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  return ctx.tx.query(`select id, environment, trigger, ref, commit_sha, status, stages, created_at, finished_at, (select full_name from users where tenant_id = pipeline_runs.tenant_id and id = pipeline_runs.created_by) as started_by from pipeline_runs where tenant_id = $1 and project_id = $2 order by created_at desc limit 50`, [ctx.tenantId, projectId]);
}

export async function getRun(ctx: RecordCtx, projectId: string, runId: string) {
  const r = await ctx.tx.one(`select id, environment, trigger, ref, commit_sha, status, stages, created_at, finished_at from pipeline_runs where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, runId]);
  if (!r) throw notFound('Pipeline run not found');
  return r;
}
