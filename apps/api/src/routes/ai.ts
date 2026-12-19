import { objectPerm } from '@synapse/shared';
import { Hono } from 'hono';
import { z } from 'zod';
const uuid = z.string().uuid();
import type { AppEnv } from '../env';
import { ApiError, forbidden, notFound } from '../lib/errors';
import { requireAdmin, scope } from '../middleware';
import { aiAllowed, chatbotAllowed, chatProvidersGrant } from '../services/system';
import { type AiCtx, analyzeSentiment, askKnowledgeBase, draftEmail, invoiceSubject, nextBestActions, scoreLead, summarizeRecord } from '../services/ai/features';
import { AiUnavailableError, availableProviders, chatWith, userProvider } from '../services/ai/router';
import { assertSafeBaseUrl, createProviderSchema, encryptKey, hint, loadUserProviders, normaliseCreate, providerNeedsKey, tenantAiSettings, updateProviderSchema } from '../services/ai/tenant-providers';
import { providerCatalog } from '../services/ai/provider-catalog';
import { enqueue } from '../services/jobs';
import { getRecord } from '../services/records';
import { safeCtx } from './public';

function aiCtx(c: { env: AppEnv['Bindings']; var: AppEnv['Variables'] }): AiCtx {
  return { env: c.env, db: c.var.db, tenantId: c.var.tenant.id, userId: c.var.principal.user.id, requestId: c.var.requestId, meta: c.var.meta, builtinAi: aiAllowed(c.var.principal), builtinAiProviders: chatProvidersGrant(c.var.principal), sessionId: c.var.principal.sessionId };
}

/** Confirms the caller may read the record before any AI feature touches it. */
async function assertReadable(c: { var: AppEnv['Variables'] }, objectKey: string, id: string) {
  await c.var.db.tx(scope(c, true), (tx) => getRecord({ tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id }, objectKey, id));
}

const mapAiError = (e: unknown) => {
  if (e instanceof AiUnavailableError) return new ApiError(503, 'ai_unavailable', 'AI is temporarily unavailable. Configure Workers AI, Groq or Gemini, or try again later.');
  return e;
};

export const aiRoutes = new Hono<AppEnv>()
  .get('/status', async (c) => {
    const { own, settings } = await c.var.db.tx(scope(c, true), async (tx) => ({
      own: await tx.query<{ provider: string; model: string; allow_pii: boolean }>(
        `select provider, model, allow_pii from tenant_ai_providers where tenant_id = $1 and is_enabled order by priority`,
        [c.var.tenant.id],
      ),
      settings: await tenantAiSettings(tx, c.var.tenant.id),
    }));
    return c.json({
      workspaceProviders: own,
      platformFallback: settings.platformFallback,
      platformProviders: settings.platformFallback ? availableProviders(c.env, false) : [],
      vectorSearch: !!c.env.VECTORIZE,
    });
  })
  .post('/score/lead/:id', async (c) => {
    const id = c.req.param('id');
    if (objectPerm(c.var.principal.permissions, 'lead').update === 'none') throw forbidden();
    await assertReadable(c, 'lead', id);
    return c.json(await scoreLead(aiCtx(c), id).catch((e) => Promise.reject(mapAiError(e))));
  })
  .post('/summarize/:object/:id', async (c) => {
    const { object, id } = c.req.param();
    await assertReadable(c, object, id);
    return c.json(await summarizeRecord(aiCtx(c), object, id).catch((e) => Promise.reject(mapAiError(e))));
  })
  .post('/next-actions/:object/:id', async (c) => {
    const { object, id } = c.req.param();
    await assertReadable(c, object, id);
    return c.json(await nextBestActions(aiCtx(c), object, id).catch((e) => Promise.reject(mapAiError(e))));
  })
  .post('/draft-email/:object/:id', async (c) => {
    const { object, id } = c.req.param();
    const b = z.object({ intent: z.string().min(3).max(500), incoming: z.string().max(10_000).optional() }).parse(await c.req.json());
    await assertReadable(c, object, id);
    return c.json(await draftEmail(aiCtx(c), object, id, b.intent, b.incoming).catch((e) => Promise.reject(mapAiError(e))));
  })
  .post('/subject/invoice/:id', async (c) => {
    const id = c.req.param('id');
    await assertReadable(c, 'invoice', id);
    return c.json(await invoiceSubject(aiCtx(c), id).catch((e) => Promise.reject(mapAiError(e))));
  })
  .post('/sentiment', async (c) => {
    const b = z.object({ text: z.string().min(1).max(10_000) }).parse(await c.req.json());
    return c.json(await analyzeSentiment(aiCtx(c), b.text).catch((e) => Promise.reject(mapAiError(e))));
  })

  // ---------------------------------------------------------------- knowledge base (RAG)
  .get('/kb/documents', async (c) =>
    c.json({ items: await c.var.db.tx(scope(c, true), (tx) => tx.query(`select id, title, source, status, chunk_count, error, created_at from kb_documents where tenant_id = $1 order by created_at desc`, [c.var.tenant.id])) }),
  )
  .post('/kb/documents', requireAdmin('ai'), async (c) => {
    const b = z.object({ title: z.string().min(1).max(200), content: z.string().min(1).max(500_000), source: z.string().max(500).optional() }).parse(await c.req.json());
    const doc = await c.var.db.tx(scope(c), (tx) =>
      tx.one<{ id: string }>(`insert into kb_documents (tenant_id, title, source, content) values ($1,$2,$3,$4) returning id`, [c.var.tenant.id, b.title, b.source ?? null, b.content]),
    );
    await enqueue(c.env, safeCtx(c), [{ type: 'kb.index', tenantId: c.var.tenant.id, documentId: doc!.id }]);
    return c.json({ id: doc!.id, status: 'pending' }, 202);
  })
  .delete('/kb/documents/:id', requireAdmin('ai'), async (c) => {
    const id = z.string().uuid().parse(c.req.param('id'));
    const chunkIds = await c.var.db.tx(scope(c), async (tx) => {
      const ids = await tx.query<{ id: string }>(`select id from kb_chunks where tenant_id = $1 and document_id = $2`, [c.var.tenant.id, id]);
      const del = await tx.query(`delete from kb_documents where tenant_id = $1 and id = $2 returning id`, [c.var.tenant.id, id]);
      if (!del.length) throw notFound();
      return ids.map((r) => r.id);
    });
    if (c.env.VECTORIZE && chunkIds.length) await c.env.VECTORIZE.deleteByIds(chunkIds).catch(() => undefined);
    return c.json({ ok: true });
  })
  // ---------------------------------------------------------------- AI provider catalogue + setup guides (any user)
  .get('/provider-catalog', async (c) => c.json({ providers: providerCatalog() }))
  // ---------------------------------------------------------------- my own AI providers (any user)
  .get('/me/ai-providers', async (c) =>
    c.json({
      encryptionConfigured: !!c.env.DATA_ENCRYPTION_KEY,
      builtinAccess: aiAllowed(c.var.principal),
      items: await c.var.db.tx(scope(c, true), (tx) =>
        tx.query(`select id, provider, label, model, base_url, key_hint, allow_pii, priority, is_enabled, local, last_used_at, last_error, created_at from user_ai_providers where tenant_id = $1 and user_id = $2 order by local desc, priority, created_at`, [c.var.tenant.id, c.var.principal.user.id]),
      ),
    }))
  .post('/me/ai-providers', async (c) => {
    const b = createProviderSchema.parse(await c.req.json());
    const n = normaliseCreate(b);
    const key = b.apiKey?.trim() || 'local';
    const cipher = await encryptKey(c.env, c.var.tenant.id, key);
    const row = await c.var.db.tx(scope(c), (tx) =>
      tx.one(
        `insert into user_ai_providers (tenant_id, user_id, provider, label, model, base_url, secret_ciphertext, key_hint, allow_pii, priority, local)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning id, provider, label, model, base_url, key_hint, allow_pii, priority, is_enabled, local`,
        [c.var.tenant.id, c.var.principal.user.id, b.provider, n.label, n.model, n.baseUrl, cipher, hint(providerNeedsKey(b.provider, n.local) ? key : 'local'), b.allowPii, b.priority, n.local],
      ),
    );
    return c.json(row, 201);
  })
  .patch('/me/ai-providers/:id', async (c) => {
    const pid = uuid.parse(c.req.param('id'));
    const b = updateProviderSchema.parse(await c.req.json());
    const cipher = b.apiKey ? await encryptKey(c.env, c.var.tenant.id, b.apiKey) : null;
    const baseUrl = b.baseUrl ? assertSafeBaseUrl(b.baseUrl, { allowLocal: b.local === true }) : null;
    const row = await c.var.db.tx(scope(c), (tx) =>
      tx.one(
        `update user_ai_providers set label = coalesce($4, label), model = coalesce($5, model),
            base_url = case when $6::boolean then $7 else base_url end,
            secret_ciphertext = coalesce($8, secret_ciphertext), key_hint = coalesce($9, key_hint),
            allow_pii = coalesce($10, allow_pii), priority = coalesce($11, priority), is_enabled = coalesce($12, is_enabled),
            local = coalesce($13, local),
            last_error = case when $8 is not null then null else last_error end, updated_at = now()
          where tenant_id = $1 and id = $2 and user_id = $3
          returning id, provider, label, model, base_url, key_hint, allow_pii, priority, is_enabled, local`,
        [c.var.tenant.id, pid, c.var.principal.user.id, b.label ?? null, b.model ?? null, b.baseUrl !== undefined, baseUrl, cipher, b.apiKey ? hint(b.apiKey) : null, b.allowPii ?? null, b.priority ?? null, b.isEnabled ?? null, b.local ?? null],
      ),
    );
    if (!row) throw notFound();
    return c.json(row);
  })
  .delete('/me/ai-providers/:id', async (c) => {
    const rows = await c.var.db.tx(scope(c), (tx) => tx.query(`delete from user_ai_providers where tenant_id = $1 and id = $2 and user_id = $3 returning id`, [c.var.tenant.id, uuid.parse(c.req.param('id')), c.var.principal.user.id]));
    if (!rows.length) throw notFound();
    return c.json({ ok: true });
  })
  .post('/me/ai-providers/:id/test', async (c) => {
    const pid = uuid.parse(c.req.param('id'));
    const cfg = (await c.var.db.tx(scope(c, true), (tx) => loadUserProviders(c.env, tx, c.var.tenant.id, c.var.principal.user.id))).find((p) => p.id === pid);
    if (!cfg) throw notFound('Provider not found or disabled');
    const started = Date.now();
    try {
      const r = await chatWith([{ ...userProvider(cfg), allowPii: true }], { task: 'provider_test', containsPii: false, maxTokens: 20, messages: [{ role: 'user', content: 'Reply with the single word OK.' }] });
      await c.var.db.tx(scope(c), (tx) => tx.query(`update user_ai_providers set last_used_at = now(), last_error = null where tenant_id = $1 and id = $2 and user_id = $3`, [c.var.tenant.id, pid, c.var.principal.user.id]));
      return c.json({ ok: true, reply: r.text.slice(0, 60), latencyMs: Date.now() - started });
    } catch (e) {
      const msg = (e as Error).message.replace(/^All AI providers failed: /, '').slice(0, 300);
      await c.var.db.tx(scope(c), (tx) => tx.query(`update user_ai_providers set last_error = $3 where tenant_id = $1 and id = $2 and user_id = $4`, [c.var.tenant.id, pid, msg, c.var.principal.user.id]));
      return c.json({ ok: false, error: msg }, 200);
    }
  })
  .post('/kb/ask', async (c) => {
    if (!chatbotAllowed(c.var.principal, !!c.var.portal)) throw forbidden('The AI assistant is not enabled for your account. Ask an admin to turn it on.');
    const b = z.object({ question: z.string().min(3).max(1000) }).parse(await c.req.json());
    // clients, CAs and granted users may use built-in AI for the chatbot even without general AI access
    const ctx = { ...aiCtx(c), builtinAi: chatbotAllowed(c.var.principal, !!c.var.portal) };
    return c.json(await askKnowledgeBase(ctx, b.question).catch((e) => Promise.reject(mapAiError(e))));
  });
