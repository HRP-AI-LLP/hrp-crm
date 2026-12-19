/** AI delivery (mounted at /api/v1): runs of specialist agents, documents and diagrams. */
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { notFound } from '../lib/errors';
import { requireAdmin, scope } from '../middleware';
import type { AiCtx } from '../services/ai/features';
import { enqueue } from '../services/jobs';
import type { RecordCtx } from '../services/records';
import * as ps from '../services/product-studio';
import * as sd from '../services/sdlc';
import * as cc from '../services/cloud-connections';
import * as acoder from '../services/ai-coder';
import * as dep from '../services/deploy';
import * as pl from '../services/pipeline';
import * as dm from '../services/delivery-metrics';
import * as voice from '../services/voice';
import { safeCtx } from './public';
import { aiAllowed, chatProvidersGrant } from '../services/system';
import { publishProject } from '../realtime';

const uuid = z.string().uuid();
const id = (c: { req: { param: (k: string) => string } }, k = 'id') => {
  const v = c.req.param(k);
  if (!uuid.safeParse(v).success) throw notFound();
  return v;
};
function run<T>(c: Context<AppEnv>, fn: (ctx: RecordCtx) => Promise<T>, readOnly = false) {
  return c.var.db.tx(scope(c, readOnly), (tx) => fn({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id }));
}
const ai = (c: Context<AppEnv>): AiCtx => ({ env: c.env, db: c.var.db, tenantId: c.var.tenant.id, userId: c.var.principal.user.id, meta: c.var.meta, requestId: c.var.requestId, builtinAi: aiAllowed(c.var.principal), builtinAiProviders: chatProvidersGrant(c.var.principal), sessionId: c.var.principal.sessionId });
const advance = (c: Context<AppEnv>, runId: string) => enqueue(c.env, safeCtx(c), [{ type: 'sdlc.advance', tenantId: c.var.tenant.id, runId }]);

export const sdlcRoutes = new Hono<AppEnv>()
  // idea → product
  .post('/sdlc/studio/files', async (c) => {
    const name = z.string().trim().min(1).max(255).parse(c.req.query('name'));
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const { assertUpload } = await import('../services/project-docs');
    assertUpload(bytes.length);
    return c.json(await run(c, (ctx) => ps.stageFile(ctx, c.env, name, bytes)), 201);
  })
  .post('/sdlc/studio/start', async (c) => {
    const body = ps.ideaSchema.parse(await c.req.json());
    const r = await run(c, (ctx) => ps.startFromIdea(ctx, body));
    if (r.readDocs) await enqueue(c.env, safeCtx(c), [{ type: 'projectdoc.read', tenantId: c.var.tenant.id, projectId: r.projectId, userId: c.var.principal.user.id }]);
    if (r.advance) await advance(c, r.runId);
    return c.json({ projectId: r.projectId, runId: r.runId, name: r.name, documents: r.documents, link: `/projects/${r.projectId}` }, 201);
  })
  .get('/sdlc/studio/:id', async (c) => c.json(await run(c, (ctx) => ps.studioStatus(ctx, id(c)), true)))
  .get('/projects/:id/ai-rules', async (c) => c.json(await run(c, (ctx) => ps.getRules(ctx, id(c)), true)))
  .put('/projects/:id/ai-rules', async (c) => {
    const b = ps.rulesSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => ps.saveRules(ctx, id(c), b.rules)));
  })
  .get('/sdlc/catalogue', (c) => c.json(sd.catalogue()))
  .get('/sdlc/cloud/providers', (c) => c.json({ providers: cc.cloudProviders() }))
  .get('/sdlc/projects/:id/cloud', async (c) => c.json(await run(c, (ctx) => cc.listConnections(ctx, id(c)), true)))
  .post('/sdlc/projects/:id/cloud', async (c) => {
    const b = cc.connectionSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => cc.createConnection(ctx, c.env, id(c), b)), 201);
  })
  .delete('/sdlc/cloud/:id', async (c) => c.json(await run(c, (ctx) => cc.deleteConnection(ctx, id(c)))))
  .post('/sdlc/projects/:id/repos/create', async (c) => {
    const b = cc.createRepoSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => cc.createRepository(ctx, c.env, id(c), b)), 201);
  })
  // in-server AI coder: pull repo → propose edits → review diffs → commit & open PR
  .post('/projects/:id/ai-coder/sessions', async (c) => {
    const b = acoder.proposeSchema.parse(await c.req.json());
    const repo = await run(c, (ctx) => acoder.repoForCoder(ctx, id(c)));
    return c.json(await acoder.propose(c.var.db, ai(c), c.env, scope(c), id(c), repo, b.prompt), 201);
  })
  .get('/projects/:id/ai-coder/sessions', async (c) => c.json(await run(c, (ctx) => acoder.listSessions(ctx, id(c)), true)))
  .get('/ai-coder/sessions/:id', async (c) => c.json(await run(c, (ctx) => acoder.getSession(ctx, id(c)), true)))
  .post('/ai-coder/sessions/:id/commit', async (c) => {
    await run(c, (ctx) => acoder.assertSessionManage(ctx, id(c)));
    return c.json(await acoder.commit(c.var.db, c.env, scope(c), id(c)));
  })
  .post('/ai-coder/sessions/:id/discard', async (c) => c.json(await run(c, (ctx) => acoder.discard(ctx, id(c)))))
  // deploy orchestration: pipeline choice, CI scaffolding, build/publish triggers
  .get('/projects/:id/deploy/settings', async (c) => c.json(await run(c, (ctx) => dep.getSettings(ctx, id(c)), true)))
  .put('/projects/:id/deploy/settings', async (c) => {
    const b = dep.settingsSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => dep.setSettings(ctx, id(c), b)));
  })
  .post('/projects/:id/deploy/ci', async (c) => {
    await run(c, (ctx) => dep.assertDeployManage(ctx, id(c)));
    return c.json(await dep.scaffoldCi(c.var.db, c.env, scope(c), id(c)), 201);
  })
  .post('/projects/:id/deploy/run', async (c) => {
    const b = dep.deploySchema.parse(await c.req.json());
    c.executionCtx?.waitUntil?.(publishProject(c.env, c.var.tenant.id, id(c), 'pipeline'));
    await run(c, (ctx) => dep.assertDeployManage(ctx, id(c)));
    const out = await dep.triggerDeploy(c.var.db, c.env, scope(c), id(c), b.target);
    await run(c, (ctx) => pl.startRun(ctx, id(c), { environment: b.target, trigger: 'deploy' })).catch(() => undefined);
    return c.json(out);
  })
  .get('/projects/:id/deploy/status', async (c) => {
    await run(c, (ctx) => dep.assertDeployManage(ctx, id(c)));
    return c.json(await dep.deployStatus(c.var.db, c.env, scope(c), id(c)));
  })
  // CI/CD pipelines (Jenkins-style): environments, runs, per-stage status
  .get('/projects/:id/pipeline/config', async (c) => c.json(await run(c, (ctx) => pl.getConfig(ctx, id(c)), true)))
  .put('/projects/:id/pipeline/config', async (c) => { const b = pl.configSchema.parse(await c.req.json()); return c.json(await run(c, (ctx) => pl.setConfig(ctx, id(c), b))); })
  .get('/projects/:id/pipeline/environments', async (c) => c.json({ items: await run(c, (ctx) => pl.listEnvironments(ctx, id(c)), true) }))
  .post('/projects/:id/pipeline/environments', async (c) => { const b = pl.envSchema.parse(await c.req.json()); return c.json(await run(c, (ctx) => pl.saveEnvironment(ctx, id(c), null, b)), 201); })
  .patch('/projects/:id/pipeline/environments/:eid', async (c) => { const b = pl.envSchema.parse(await c.req.json()); return c.json(await run(c, (ctx) => pl.saveEnvironment(ctx, id(c), id(c, 'eid'), b))); })
  .delete('/projects/:id/pipeline/environments/:eid', async (c) => c.json(await run(c, (ctx) => pl.deleteEnvironment(ctx, id(c), id(c, 'eid')))))
  .get('/projects/:id/pipeline/runs', async (c) => c.json({ items: await run(c, (ctx) => pl.listRuns(ctx, id(c)), true) }))
  .post('/projects/:id/pipeline/runs', async (c) => { const b = pl.startSchema.parse(await c.req.json()); const r = await run(c, (ctx) => pl.startRun(ctx, id(c), b)); c.executionCtx?.waitUntil?.(publishProject(c.env, c.var.tenant.id, id(c), 'pipeline')); return c.json(r, 201); })
  .get('/projects/:id/pipeline/runs/:rid', async (c) => c.json(await run(c, (ctx) => pl.getRun(ctx, id(c), id(c, 'rid')), true)))
  .post('/projects/:id/pipeline/runs/:rid/stage', async (c) => { const b = pl.stageSchema.parse(await c.req.json()); const r = await run(c, (ctx) => pl.updateStage(ctx, id(c), id(c, 'rid'), b)); c.executionCtx?.waitUntil?.(publishProject(c.env, c.var.tenant.id, id(c), 'pipeline')); return c.json(r); })
  .post('/projects/:id/pipeline/runs/:rid/cancel', async (c) => { const r = await run(c, (ctx) => pl.cancelRun(ctx, id(c), id(c, 'rid'))); c.executionCtx?.waitUntil?.(publishProject(c.env, c.var.tenant.id, id(c), 'pipeline')); return c.json(r); })
  // delivery analytics (DORA + review health)
  .get('/projects/:id/delivery/metrics', async (c) => c.json(await run(c, (ctx) => dm.deliveryMetrics(ctx, id(c), dm.metricsWindow(c.req.query('days'))), true)))
  // voice models (Parth / assistant): configurable providers with multi-key fallback
  .get('/assistant/voice/registry', (c) => c.json(voice.voiceRegistry()))
  .get('/assistant/voice/providers', requireAdmin('metadata'), async (c) => c.json(await run(c, (ctx) => voice.listVoiceProviders(ctx), true)))
  .post('/assistant/voice/providers', requireAdmin('metadata'), async (c) => {
    const b = voice.providerSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => voice.createVoiceProvider(ctx, c.env, b)), 201);
  })
  .patch('/assistant/voice/providers/:id', requireAdmin('metadata'), async (c) => {
    const b = voice.providerPatchSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => voice.updateVoiceProvider(ctx, c.env, id(c), b)));
  })
  .delete('/assistant/voice/providers/:id', requireAdmin('metadata'), async (c) => c.json(await run(c, (ctx) => voice.deleteVoiceProvider(ctx, id(c)))))
  .post('/assistant/voice/tts', async (c) => {
    const b = z.object({ text: z.string().trim().min(1).max(5000), lang: z.string().max(20).optional() }).parse(await c.req.json());
    const out = await run(c, (ctx) => voice.synthesize(ctx, c.env, b));
    return c.body(new Uint8Array(out.audio), 200, { 'content-type': out.contentType, 'cache-control': 'no-store', 'x-voice-provider': out.provider });
  })
  .post('/assistant/voice/stt', async (c) => {
    const ct = c.req.header('content-type') || 'audio/webm';
    const lang = c.req.query('lang') || undefined;
    const audio = await c.req.arrayBuffer();
    if (!audio.byteLength) return c.json({ error: { message: 'No audio' } }, 400);
    return c.json(await run(c, (ctx) => voice.transcribe(ctx, c.env, { audio, contentType: ct, lang })));
  })
  .get('/sdlc/projects/:id/agents', async (c) => c.json(await run(c, (ctx) => sd.listProjectAgents(ctx, id(c)), true)))
  .post('/sdlc/projects/:id/agents', async (c) => {
    const b = sd.agentSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.saveProjectAgent(ctx, id(c), b)), 201);
  })
  .put('/sdlc/projects/:pid/agents/:id', async (c) => {
    const b = sd.agentSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.saveProjectAgent(ctx, c.req.param('pid'), b, id(c))));
  })
  .delete('/sdlc/projects/:pid/agents/:id', async (c) => c.json(await run(c, (ctx) => sd.deleteProjectAgent(ctx, c.req.param('pid'), id(c)))))
  .get('/sdlc/runs', async (c) => {
    const p = c.req.query('projectId');
    return c.json({ items: await run(c, (ctx) => sd.listRuns(ctx, p && uuid.safeParse(p).success ? p : null), true) });
  })
  .post('/sdlc/runs', async (c) => {
    const body = sd.createRunSchema.parse(await c.req.json());
    const r = await run(c, (ctx) => sd.createRun(ctx, body));
    if (r.advance) await advance(c, r.id);
    return c.json({ id: r.id }, 201);
  })
  .get('/sdlc/runs/:id', async (c) => c.json(await run(c, (ctx) => sd.getRun(ctx, id(c)), true)))
  .put('/sdlc/runs/:id/plan', async (c) => {
    const body = sd.planSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.savePlan(ctx, id(c), body)));
  })
  .post('/sdlc/runs/:id/start', async (c) => {
    await run(c, (ctx) => sd.startRun(ctx, id(c)));
    await advance(c, id(c));
    return c.json({ ok: true });
  })
  .patch('/sdlc/runs/:id/review-mode', async (c) => {
    const b = z.object({ reviewMode: z.enum(['each', 'key', 'none']) }).parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.setReviewMode(ctx, id(c), b.reviewMode)));
  })
  .post('/sdlc/runs/:id/steps/bulk', async (c) => {
    const b = z.object({ action: z.enum(['auto', 'review', 'remove']), stepIds: z.array(uuid).min(1).max(60) }).parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.bulkSteps(ctx, id(c), b.action, b.stepIds)));
  })
  .post('/sdlc/runs/:id/cancel', async (c) => c.json(await run(c, (ctx) => sd.cancelRun(ctx, id(c)))))
  .put('/sdlc/runs/:id/preview', async (c) => {
    const b = sd.previewSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.setPreview(ctx, id(c), b)));
  })
  .put('/sdlc/runs/:id/cloud', async (c) => {
    const b = sd.runCloudSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.setRunCloud(ctx, id(c), b.connectionId)));
  })
  .post('/sdlc/runs/:id/resume', async (c) => {
    const b = z.object({ action: z.enum(['stop', 'continue']), redo: z.array(z.string().uuid()).max(50).optional() }).parse(await c.req.json());
    const r = await run(c, (ctx) => sd.resumePausedRun(ctx, id(c), b.action, b.redo ?? []));
    if (r.advance) await advance(c, id(c));
    return c.json({ ok: true, status: r.status });
  })
  .delete('/sdlc/runs/:id', async (c) => c.json(await run(c, (ctx) => sd.deleteRun(ctx, id(c)))))
  .post('/sdlc/steps/:id/review', async (c) => {
    const body = sd.reviewSchema.parse(await c.req.json());
    const r = await run(c, async (ctx) => {
      const out = await sd.reviewStep(ctx, id(c), body);
      const s = await ctx.tx.one<{ run_id: string }>(`select run_id from sdlc_steps where tenant_id = $1 and id = $2`, [ctx.tenantId, id(c)]);
      return { ...out, runId: s!.run_id };
    });
    if (r.advance) await advance(c, r.runId);
    return c.json({ ok: true, output: r.output ?? null });
  })
  .post('/sdlc/steps/:id/clarify', async (c) => {
    const body = sd.clarifySchema.parse(await c.req.json());
    const r = await run(c, async (ctx) => {
      const out = await sd.answerStep(ctx, id(c), body);
      const s = await ctx.tx.one<{ run_id: string }>(`select run_id from sdlc_steps where tenant_id = $1 and id = $2`, [ctx.tenantId, id(c)]);
      return { ...out, runId: s!.run_id };
    });
    if (r.advance) await advance(c, r.runId);
    return c.json({ ok: true });
  })
  .get('/sdlc/artifacts', async (c) => {
    const p = c.req.query('projectId');
    const kind = c.req.query('kind');
    return c.json({
      items: await run(
        c,
        (ctx) => sd.listArtifacts(ctx, { projectId: p && uuid.safeParse(p).success ? p : null, kind: kind === 'document' || kind === 'diagram' ? kind : null, q: c.req.query('q') ?? null, approved: c.req.query('approved') === '1' }),
        true,
      ),
    });
  })
  .post('/sdlc/artifacts', async (c) => {
    const body = sd.newArtifactSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.createArtifact(ctx, body)), 201);
  })
  .get('/sdlc/artifacts/:id', async (c) => c.json(await run(c, (ctx) => sd.getArtifact(ctx, id(c)), true)))
  .put('/sdlc/artifacts/:id', async (c) => {
    const body = sd.saveArtifactSchema.parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.saveArtifact(ctx, id(c), body)));
  })
  .delete('/sdlc/artifacts/:id', async (c) => c.json(await run(c, (ctx) => sd.deleteArtifact(ctx, id(c)))))
  .post('/sdlc/artifacts/:id/improve', async (c) => {
    const b = sd.improveSchema.parse(await c.req.json());
    const r = await run(c, async (ctx) => {
      const out = await sd.improveArtifact(ctx, id(c), b);
      const a = await ctx.tx.one<{ run_id: string }>(`select run_id from sdlc_artifacts where tenant_id = $1 and id = $2`, [ctx.tenantId, id(c)]);
      return { ...out, runId: a!.run_id };
    });
    if (r.advance) await advance(c, r.runId);
    return c.json({ ok: true });
  })
  .get('/sdlc/artifacts/:id/versions/:v', async (c) => {
    const v = z.coerce.number().int().min(1).parse(c.req.param('v'));
    return c.json(await run(c, (ctx) => sd.artifactVersion(ctx, id(c), v), true));
  })
  .put('/sdlc/artifacts/:id/drawio', async (c) => {
    const b = z.object({ xml: z.string().min(20).max(2_000_000) }).parse(await c.req.json());
    return c.json(await run(c, (ctx) => sd.saveDrawio(ctx, id(c), b.xml)));
  })
  .post('/sdlc/diagrams/generate', async (c) => {
    const body = sd.diagramSchema.parse(await c.req.json());
    const context = await run(c, (ctx) => sd.diagramContext(ctx, body.projectId), true);
    const d = await sd.generateDiagram(ai(c), body, context);
    const saved = body.save ? await run(c, (ctx) => sd.saveGenerated(ctx, body.projectId, d)) : null;
    return c.json({ ...d, id: saved?.id ?? null });
  })
  .post('/sdlc/diagrams/render', async (c) => c.json(sd.renderDiagram(sd.renderSchema.parse(await c.req.json()).spec)))
  .post('/sdlc/documents/generate', async (c) => {
    const b = z
      .object({ prompt: z.string().trim().min(5).max(20000), docType: z.string().max(40).default('custom'), title: z.string().trim().max(200).nullish(), projectId: z.string().uuid().nullish() })
      .parse(await c.req.json());
    const dt = sd.DOC_TYPES[b.docType] ?? sd.DOC_TYPES.custom!;
    const title = b.title?.trim() || (b.docType === 'custom' ? b.prompt.split('\n')[0]!.slice(0, 100) : dt.label);
    const r = await run(c, (ctx) =>
      sd.createRun(ctx, {
        goal: b.prompt,
        title,
        projectId: b.projectId ?? null,
        template: 'custom',
        reviewMode: 'none',
        autoStart: true,
        steps: [{ agent: dt.agent, kind: 'document', title, docType: sd.DOC_TYPES[b.docType] ? b.docType : 'custom' }],
      }),
    );
    await advance(c, r.id);
    return c.json({ runId: r.id }, 201);
  });
