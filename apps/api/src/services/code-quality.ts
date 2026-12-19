/**
 * Code quality gates & security scanners. A project's quality gate (coding standards the AI reviewer
 * must enforce + thresholds) lives on projects.custom.codeGate; third-party scanner connections
 * (SonarQube, Checkmarx, Black Duck, Snyk, Semgrep, …) live in code_scanners. A submission can only
 * be approved/pushed when the gate passes: the AI review within thresholds and every blocking
 * scanner not failing. SonarQube status can be fetched directly; other tools post their result to
 * the report endpoint from CI.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { badRequest, notFound } from '../lib/errors';
import type { Tx } from '../lib/db';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import type { RecordCtx } from './records';
import { projectAccess } from './projects';
import { assertSafeBaseUrl } from './ai/tenant-providers';

export const SEVERITY = ['low', 'medium', 'high', 'critical'] as const;
export type Severity = (typeof SEVERITY)[number];

export interface CodeGate {
  standards?: string; // coding standards / rules fed to the AI reviewer
  minScore?: number; // minimum AI review score (0–100)
  maxSeverity?: Severity; // highest AI-review gap severity allowed
  blockOnFail?: boolean; // gate blocks approval (default true)
}

export const gateSchema = z.object({
  standards: z.string().trim().max(20_000).nullish(),
  minScore: z.number().int().min(0).max(100).nullish(),
  maxSeverity: z.enum(SEVERITY).nullish(),
  blockOnFail: z.boolean().nullish(),
});

export async function getGate(tx: Tx, tenantId: string, projectId: string): Promise<CodeGate> {
  const r = await tx.one<{ gate: CodeGate | null }>(`select custom->'codeGate' as gate from projects where tenant_id = $1 and id = $2`, [tenantId, projectId]);
  return { blockOnFail: true, maxSeverity: 'high', ...(r?.gate ?? {}) };
}

export async function setGate(ctx: RecordCtx, projectId: string, input: z.infer<typeof gateSchema>) {
  await projectAccess(ctx, projectId, 'manage');
  const cur = await getGate(ctx.tx, ctx.tenantId, projectId);
  const gate: CodeGate = {
    standards: input.standards ?? cur.standards,
    minScore: input.minScore ?? cur.minScore,
    maxSeverity: input.maxSeverity ?? cur.maxSeverity,
    blockOnFail: input.blockOnFail ?? cur.blockOnFail,
  };
  await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{codeGate}', $3::jsonb), updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, JSON.stringify(gate)]);
  return gate;
}

type ScannerRow = { id: string; provider: string; name: string; base_url: string | null; project_key: string | null; enabled: boolean; blocking: boolean; last_status: string; last_report: unknown; last_at: string | null };
const mask = (r: ScannerRow) => ({ id: r.id, provider: r.provider, name: r.name, baseUrl: r.base_url, projectKey: r.project_key, enabled: r.enabled, blocking: r.blocking, status: r.last_status, report: r.last_report, lastAt: r.last_at });

export async function listScanners(ctx: RecordCtx, projectId: string) {
  const { level } = await projectAccess(ctx, projectId, 'view');
  const rows = await ctx.tx.query<ScannerRow & { webhook_secret: string }>(`select id, provider, name, base_url, project_key, enabled, blocking, last_status, last_report, last_at, webhook_secret from code_scanners where tenant_id = $1 and project_id = $2 order by created_at`, [ctx.tenantId, projectId]);
  return rows.map((r) => ({ ...mask(r), ...(level === 'manage' ? { webhookToken: r.webhook_secret } : {}) }));
}

export async function policy(ctx: RecordCtx, projectId: string) {
  const { level } = await projectAccess(ctx, projectId, 'view');
  return { gate: await getGate(ctx.tx, ctx.tenantId, projectId), scanners: await listScanners(ctx, projectId), canManage: level === 'manage' };
}

export const scannerSchema = z.object({
  provider: z.enum(['sonarqube', 'checkmarx', 'blackduck', 'snyk', 'semgrep', 'codacy', 'coverity', 'other']),
  name: z.string().trim().min(1).max(80),
  baseUrl: z.string().trim().max(300).nullish(),
  projectKey: z.string().trim().max(200).nullish(),
  token: z.string().trim().max(500).nullish(),
  blocking: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

export async function addScanner(ctx: RecordCtx, env: Env, projectId: string, input: z.infer<typeof scannerSchema>) {
  await projectAccess(ctx, projectId, 'manage');
  const cipher = input.token && env.DATA_ENCRYPTION_KEY ? await encryptSecret(env.DATA_ENCRYPTION_KEY, input.token, ctx.tenantId) : null;
  const row = await ctx.tx.one<ScannerRow>(
    `insert into code_scanners (tenant_id, project_id, provider, name, base_url, project_key, secret_ciphertext, blocking, enabled)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id, provider, name, base_url, project_key, enabled, blocking, last_status, last_report, last_at`,
    [ctx.tenantId, projectId, input.provider, input.name, input.baseUrl ?? null, input.projectKey ?? null, cipher, input.blocking ?? true, input.enabled ?? true],
  );
  return mask(row!);
}

export async function updateScanner(ctx: RecordCtx, env: Env, projectId: string, id: string, input: Partial<z.infer<typeof scannerSchema>>) {
  await projectAccess(ctx, projectId, 'manage');
  const cipher = input.token && env.DATA_ENCRYPTION_KEY ? await encryptSecret(env.DATA_ENCRYPTION_KEY, input.token, ctx.tenantId) : null;
  const row = await ctx.tx.one<ScannerRow>(
    `update code_scanners set name = coalesce($4, name), base_url = coalesce($5, base_url), project_key = coalesce($6, project_key),
        secret_ciphertext = coalesce($7, secret_ciphertext), blocking = coalesce($8, blocking), enabled = coalesce($9, enabled), updated_at = now()
      where tenant_id = $1 and project_id = $2 and id = $3 returning id, provider, name, base_url, project_key, enabled, blocking, last_status, last_report, last_at`,
    [ctx.tenantId, projectId, id, input.name ?? null, input.baseUrl ?? null, input.projectKey ?? null, cipher, input.blocking ?? null, input.enabled ?? null],
  );
  if (!row) throw notFound('Scanner not found');
  return mask(row);
}

export async function deleteScanner(ctx: RecordCtx, projectId: string, id: string) {
  await projectAccess(ctx, projectId, 'manage');
  const r = await ctx.tx.query(`delete from code_scanners where tenant_id = $1 and project_id = $2 and id = $3 returning id`, [ctx.tenantId, projectId, id]);
  if (!r.length) throw notFound('Scanner not found');
  return { ok: true };
}

/** CI or a webhook posts a scanner's result (status + optional detail). */
export async function reportScanner(ctx: RecordCtx, projectId: string, id: string, input: { status: 'passed' | 'failed' | 'error'; report?: unknown }) {
  await projectAccess(ctx, projectId, 'member');
  const r = await ctx.tx.one<ScannerRow>(
    `update code_scanners set last_status = $4, last_report = $5, last_at = now(), updated_at = now() where tenant_id = $1 and project_id = $2 and id = $3
      returning id, provider, name, base_url, project_key, enabled, blocking, last_status, last_report, last_at`,
    [ctx.tenantId, projectId, id, input.status, input.report === undefined ? null : JSON.stringify(input.report)],
  );
  if (!r) throw notFound('Scanner not found');
  return mask(r);
}

/** Fetch the current gate status from the scanner's API (SonarQube supported directly). */
export async function refreshScanner(ctx: RecordCtx, env: Env, projectId: string, id: string) {
  await projectAccess(ctx, projectId, 'member');
  const s = await ctx.tx.one<ScannerRow & { secret_ciphertext: string | null }>(`select id, provider, name, base_url, project_key, enabled, blocking, last_status, last_report, last_at, secret_ciphertext from code_scanners where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id]);
  if (!s) throw notFound('Scanner not found');
  const token = s.secret_ciphertext && env.DATA_ENCRYPTION_KEY ? await decryptSecret(env.DATA_ENCRYPTION_KEY, s.secret_ciphertext, ctx.tenantId) : null;
  let status: 'passed' | 'failed' | 'error' = 'error';
  let report: unknown = null;
  try {
    if (s.provider === 'sonarqube') {
      if (!s.base_url || !s.project_key) throw new Error('Set the SonarQube server URL and project key.');
      const safe = assertSafeBaseUrl(s.base_url, { allowLocal: true }); // blocks metadata/link-local; self-hosted LAN is allowed
      const res = await fetch(`${safe}/api/qualitygates/project_status?projectKey=${encodeURIComponent(s.project_key)}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) throw new Error(`SonarQube returned HTTP ${res.status}`);
      const j = (await res.json()) as { projectStatus?: { status?: string; conditions?: unknown[] } };
      status = j.projectStatus?.status === 'OK' ? 'passed' : j.projectStatus?.status === 'ERROR' ? 'failed' : 'error';
      report = j.projectStatus ?? null;
    } else {
      // No direct adapter yet — this provider should POST its result to the report endpoint from CI.
      throw new Error(`Automatic status fetch isn't available for ${s.provider}; have your CI POST the result to the scanner's report endpoint.`);
    }
  } catch (e) {
    await ctx.tx.query(`update code_scanners set last_status = 'error', last_report = $4, last_at = now() where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id, JSON.stringify({ error: (e as Error).message })]);
    throw badRequest((e as Error).message);
  }
  await ctx.tx.query(`update code_scanners set last_status = $4, last_report = $5, last_at = now() where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id, status, JSON.stringify(report)]);
  return { id, status, report };
}

/** Evaluate the gate for a submission. Pure read — uses the AI review + each blocking scanner's last status. */
export async function evaluateGate(tx: Tx, tenantId: string, projectId: string, sub: { ai_verdict?: string | null; ai_review?: { score?: number; gaps?: { severity?: string }[] } | null }): Promise<{ pass: boolean; reasons: string[] }> {
  const gate = await getGate(tx, tenantId, projectId);
  if (gate.blockOnFail === false) return { pass: true, reasons: [] };
  const reasons: string[] = [];
  if (sub.ai_verdict === 'fail') reasons.push('The AI review marked this change off-track (fail).');
  const score = sub.ai_review?.score;
  if (gate.minScore && typeof score === 'number' && score < gate.minScore) reasons.push(`AI review score ${score} is below the required minimum of ${gate.minScore}.`);
  const maxIdx = SEVERITY.indexOf((gate.maxSeverity ?? 'high') as Severity);
  const worst = (sub.ai_review?.gaps ?? []).reduce((m, g) => Math.max(m, SEVERITY.indexOf((g.severity ?? 'low') as Severity)), -1);
  if (maxIdx >= 0 && worst > maxIdx) reasons.push(`The AI review found a ${SEVERITY[worst]} issue, above the allowed ${gate.maxSeverity ?? 'high'}.`);
  const scanners = await tx.query<{ name: string; provider: string; last_status: string }>(`select name, provider, last_status from code_scanners where tenant_id = $1 and project_id = $2 and enabled and blocking`, [tenantId, projectId]);
  for (const sc of scanners) if (sc.last_status === 'failed') reasons.push(`${sc.name} (${sc.provider}) quality gate is failing.`);
  return { pass: reasons.length === 0, reasons };
}

/** Ingest a scanner webhook (server-to-server). Resolves the scanner by its webhook secret within the tenant. */
export async function ingestScan(tx: Tx, tenantId: string, token: string, body: Record<string, unknown>): Promise<{ ok: boolean }> {
  if (!/^[a-f0-9]{16,64}$/i.test(token)) return { ok: false };
  const sc = await tx.one<{ id: string; provider: string }>(`select id, provider from code_scanners where tenant_id = $1 and webhook_secret = $2`, [tenantId, token]);
  if (!sc) return { ok: false };
  let status: 'passed' | 'failed' | 'error' = 'error';
  const qg = (body.qualityGate as { status?: string } | undefined)?.status;
  const raw = String(body.status ?? '').toLowerCase();
  if (sc.provider === 'sonarqube' && qg) status = qg === 'OK' ? 'passed' : 'failed';
  else if (['passed', 'success', 'ok', 'green'].includes(raw)) status = 'passed';
  else if (['failed', 'fail', 'error', 'red'].includes(raw)) status = raw === 'error' ? 'error' : 'failed';
  else if (qg) status = qg === 'OK' ? 'passed' : 'failed';
  await tx.query(`update code_scanners set last_status = $3, last_report = $4, last_at = now() where tenant_id = $1 and id = $2`, [tenantId, sc.id, status, JSON.stringify(body).slice(0, 20000)]);
  return { ok: true };
}
