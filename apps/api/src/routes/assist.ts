/**
 * The unified learning layer ("Assist"), mounted at /api/v1.
 *   GET  /assist/suggest        → suggested field values and next actions for an object
 *   POST /assist/signal         → record an action/accept/dismiss signal
 *   GET  /assist/prefs          → this person's opt-out
 *   PUT  /assist/prefs          → set it
 * Suggestions are empty (never an error) when the person has opted out, so callers can always ask.
 */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { requireAdmin, scope } from '../middleware';
import type { RecordCtx } from '../services/records';
import { getAssistPrefs, rebuildNow, recordSignal, setAssistPrefs, signalSchema, suggestFields, suggestHome, suggestNext } from '../services/assist';

function rctx(c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx {
  return { tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id };
}

export const assistRoutes = new Hono<AppEnv>()
  .get('/assist/suggest', async (c) => {
    if (c.var.principal.apiKey) return c.json({ fields: [], next: [] });
    const object = z.string().min(1).max(80).parse(c.req.query('object'));
    const want = (c.req.query('kinds') ?? 'fields,next').split(',');
    // the values already on the form (for conditional field suggestions), as a JSON object of field → value
    let where: Record<string, string> = {};
    try {
      const raw = c.req.query('where');
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        where = Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean').map(([k, v]) => [k, String(v)]));
      }
    } catch {
      /* ignore a malformed where */
    }
    return c.json(
      await c.var.db.tx(scope(c, true), async (tx) => {
        const ctx = rctx(c, tx);
        if (!(await getAssistPrefs(ctx)).enabled) return { fields: [], next: [] };
        return {
          fields: want.includes('fields') ? await suggestFields(ctx, object, where) : [],
          next: want.includes('next') ? await suggestNext(ctx, object) : [],
        };
      }),
    );
  })
  .post('/assist/signal', async (c) => {
    if (c.var.principal.apiKey) return c.json({ ok: true });
    const b = signalSchema.parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => recordSignal(rctx(c, tx), b)));
  })
  .get('/assist/home', async (c) => {
    if (c.var.principal.apiKey) return c.json({ create: [] });
    return c.json({ create: await c.var.db.tx(scope(c, true), (tx) => suggestHome(rctx(c, tx))) });
  })
  .get('/assist/prefs', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => getAssistPrefs(rctx(c, tx)))))
  .put('/assist/prefs', async (c) => {
    const b = z.object({ enabled: z.boolean() }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => setAssistPrefs(rctx(c, tx), b.enabled)));
  })
  // admin: rebuild the workspace's suggestions now from recent history, instead of waiting for the nightly roll-up
  .post('/assist/rebuild', requireAdmin('ai'), async (c) => c.json(await c.var.db.tx(scope(c), (tx) => rebuildNow(rctx(c, tx)))));
