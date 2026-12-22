import { hashPassword, passwordPolicyError } from '@synapse/shared';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import { takeToken } from '../lib/ratelimit';
import { portalDecide, portalView, publicRequest, publicRoadmap } from '../services/it/product';
import type { AppEnv } from '../env';
import { ApiError, badRequest, conflict, notFound } from '../lib/errors';
import type { ChannelAccount } from '../services/channels';
import { verifyMetaSignature, webhookVerifyToken } from '../services/channels';
import { enqueue, eventJobs } from '../services/jobs';
import { ingestResendEvent } from '../services/resend-webhook';
import { confirmByCustomer, publicJob } from '../services/delivery';
import { fileHeaders, verifyFileLink } from '../services/files';
import { customerReply, publicTicket } from '../services/service';
import { getQuote, respondToQuote } from '../services/quotes';
import { createRecord, type RecordCtx } from '../services/records';
import { attachWorkerDomain, signInUrl, vanityEnabled, vanityHost } from '../services/domains';
import { isAppHost, loadMeta, resolveTenant } from '../services/tenancy';
import { realtimeConnect } from '../realtime';
import * as cq from '../services/code-quality';
import { publicList as showcasePublicList, publicItem as showcasePublicItem, publicAsset as showcasePublicAsset } from '../services/showcase';
import { noteReminder } from '../services/reminders';
import { recordConsent } from '../services/privacy';
import { systemPrincipal } from '../services/worker';

const RESERVED_SLUGS = new Set(['www', 'app', 'api', 'admin', 'mail', 'smtp', 'status', 'docs', 'help', 'support', 'billing', 'static', 'assets', 'cdn', 'auth', 'login', 'signup', 'dev', 'staging', 'prod', 'hrp', 'synapse', 'sanchalan', 'sanchalanos']);

/** System context for public endpoints acting inside one workspace. */
async function systemCtx(c: { env: AppEnv['Bindings'] }, tx: RecordCtx['tx'], tenantId: string): Promise<RecordCtx> {
  const tenant = await tx.one<{ id: string; slug: string; name: string; status: string; meta_version: number }>(`select * from tenants where id = $1`, [tenantId]);
  const meta = await loadMeta(c.env, tx, { id: tenant!.id, slug: tenant!.slug, name: tenant!.name, status: tenant!.status, metaVersion: tenant!.meta_version });
  const owner = await tx.one<{ id: string }>(`select id from users where tenant_id = $1 and is_owner limit 1`, [tenantId]);
  return { tx, meta, tenantId, principal: systemPrincipal(owner?.id ?? null, meta.objects.map((o) => o.key)) };
}

export async function verifyTurnstile(secret: string | undefined, token: string | undefined, ip: string | undefined): Promise<boolean> {
  if (!secret) return true; // not configured (dev)
  if (!token) return false;
  const form = new FormData();
  form.append('secret', secret);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form });
  const j = (await res.json()) as { success?: boolean };
  return !!j.success;
}

const signupSchema = z.object({
  workspaceName: z.string().trim().min(2).max(120),
  slug: z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, '3–40 chars: lowercase letters, digits, hyphens'),
  fullName: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string(),
  turnstileToken: z.string().optional(),
});

export const publicRoutes = new Hono<AppEnv>()
  .get('/realtime', realtimeConnect)
  .get('/health', (c) => c.json({ ok: true, env: c.env.APP_ENV, time: new Date().toISOString() }))

  /** Lets the SPA know whether the current hostname maps to a workspace. */
  .get('/showcase', async (c) => {
    const t = await resolveTenant(c.env, c.var.db, new URL(c.req.url).host, c.req.header('x-tenant') ?? null);
    if (!t || t.status !== 'active') return c.json({ tenant: null, items: [] });
    const items = await c.var.db.tx({ tenantId: t.id, readOnly: true }, (tx) => showcasePublicList(tx, t.id, c.req.query('kind') ?? undefined));
    return c.json({ tenant: { name: t.name, slug: t.slug }, items });
  })
  .get('/showcase/:slug', async (c) => {
    const t = await resolveTenant(c.env, c.var.db, new URL(c.req.url).host, c.req.header('x-tenant') ?? null);
    if (!t || t.status !== 'active') return c.json({ tenant: null, item: null }, 404);
    const item = await c.var.db.tx({ tenantId: t.id, readOnly: true }, (tx) => showcasePublicItem(tx, t.id, c.req.param('slug')));
    return c.json({ tenant: { name: t.name, slug: t.slug }, item });
  })
  .get('/showcase/:slug/file/:fileId', async (c) => {
    const t = await resolveTenant(c.env, c.var.db, new URL(c.req.url).host, c.req.header('x-tenant') ?? null);
    if (!t || t.status !== 'active') return c.json({ error: { message: 'Not found' } }, 404);
    const r = await c.var.db.tx({ tenantId: t.id, readOnly: true }, (tx) => showcasePublicAsset(tx, c.env, t.id, c.req.param('slug'), c.req.param('fileId')));
    return new Response(r.body, { headers: fileHeaders(r.file, true) });
  })
  .get('/tenant', async (c) => {
    const tenant = await resolveTenant(c.env, c.var.db, new URL(c.req.url).host, c.req.header('x-tenant') ?? null);
    return c.json({
      tenant: tenant && tenant.status === 'active' ? { slug: tenant.slug, name: tenant.name } : null,
      signupEnabled: c.env.SIGNUP_ENABLED === 'true',
      tenantHeaderAllowed: isAppHost(c.env, new URL(c.req.url).host),
      appHost: c.env.APP_HOST ?? null,
      vanityDomains: vanityEnabled(c.env) ? c.env.BASE_DOMAIN : null,
    });
  })

  .post('/signup', async () => {
    // invite-only product: no public sign-up / workspace creation
    throw new ApiError(403, 'signup_disabled', 'Workspace creation is by invitation only');
  })
  // scanner webhook (server-to-server): SonarQube/Snyk/etc. POST their result here
  .post('/scan/:slug/:token', async (c) => {
    const t = await resolveTenant(c.env, c.var.db, new URL(c.req.url).host, c.req.param('slug'));
    if (!t) return c.json({ ok: false, error: 'unknown tenant' }, 404);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const r = await c.var.db.tx({ tenantId: t.id }, (tx) => cq.ingestScan(tx, t.id, c.req.param('token'), body));
    return c.json(r, r.ok ? 200 : 404);
  })

  // ---------------------------------------------------------------------------------------------
  // Public web-to-lead forms (embeddable on any website → open CORS, no credentials)
  // ---------------------------------------------------------------------------------------------
  .use('/forms/*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'], credentials: false }))
  .get('/forms/:key', async (c) => {
    const route = await resolveRoute(c, 'form', c.req.param('key'));
    const out = await c.var.db.tx({ tenantId: route.tenant_id, readOnly: true }, async (tx) => {
      const form = await tx.one<{ name: string; object_key: string; layout: { sections: { title?: string; fields: string[] }[] }; settings: Record<string, unknown> }>(
        `select name, object_key, layout, settings from forms where tenant_id = $1 and id = $2`,
        [route.tenant_id, route.target_id],
      );
      if (!form) throw notFound();
      const tenant = await tx.one<{ id: string; slug: string; name: string; status: string; meta_version: number }>(`select * from tenants where id = $1`, [route.tenant_id]);
      const meta = await loadMeta(c.env, tx, { id: tenant!.id, slug: tenant!.slug, name: tenant!.name, status: tenant!.status, metaVersion: tenant!.meta_version });
      const obj = meta.objects.find((o) => o.key === form.object_key);
      const keys = new Set(form.layout.sections.flatMap((s) => s.fields));
      return {
        name: form.name,
        sections: form.layout.sections,
        fields: (obj?.fields ?? []).filter((f) => keys.has(f.key)).map((f) => ({ key: f.key, label: f.label, type: f.type, required: f.required, options: f.options })),
        consentText: form.settings.consentText ?? null,
      };
    });
    return c.json(out);
  })
  .post('/forms/:key', async (c) => {
    const route = await resolveRoute(c, 'form', c.req.param('key'));
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    if (body._hp) return c.json({ ok: true }); // honeypot: pretend success for bots
    const result = await c.var.db.tx({ tenantId: route.tenant_id }, async (tx) => {
      const form = await tx.one<{ object_key: string; layout: { sections: { fields: string[] }[] }; settings: { ownerId?: string; successMessage?: string; requireTurnstile?: boolean; source?: string } }>(
        `select object_key, layout, settings from forms where tenant_id = $1 and id = $2 and is_active`,
        [route.tenant_id, route.target_id],
      );
      if (!form) throw notFound();
      if (form.settings.requireTurnstile && !(await verifyTurnstile(c.env.TURNSTILE_SECRET, String(body.turnstileToken ?? ''), c.req.header('cf-connecting-ip')))) {
        throw badRequest('Bot check failed');
      }
      const tenant = await tx.one<{ id: string; slug: string; name: string; status: string; meta_version: number }>(`select * from tenants where id = $1`, [route.tenant_id]);
      const meta = await loadMeta(c.env, tx, { id: tenant!.id, slug: tenant!.slug, name: tenant!.name, status: tenant!.status, metaVersion: tenant!.meta_version });
      // only fields placed on the form are accepted
      const allowed = new Set(form.layout.sections.flatMap((s) => s.fields));
      const input: Record<string, unknown> = {};
      for (const k of allowed) if (body[k] !== undefined) input[k] = body[k];
      if (form.object_key === 'lead' && !input.source) input.source = form.settings.source ?? 'website';
      const ownerId = form.settings.ownerId ?? (await tx.one<{ id: string }>(`select id from users where tenant_id = $1 and is_owner limit 1`, [route.tenant_id]))?.id ?? null;
      // a form without a fixed owner hands its records to the assignment rules (fallback: workspace owner)
      input.owner_id = form.settings.ownerId ?? null;
      const principal = systemPrincipal(ownerId, meta.objects.map((o) => o.key));
      const { record, events } = await createRecord({ tx, meta, principal, tenantId: route.tenant_id }, form.object_key, input, { bypassPermissions: true, autoAssign: !form.settings.ownerId, fixedChoices: true });
      if ((form.object_key === 'lead' || form.object_key === 'contact') && body.consent === true) {
        // consent evidence: what was shown, when, from where (DPDP: free, specific, informed)
        await recordConsent(tx, route.tenant_id, { object: form.object_key, id: record.id }, {
          purpose: 'marketing',
          granted: true,
          source: 'web_form',
          evidence: { form: route.target_id, text: (form.settings as { consentText?: string }).consentText ?? null, ip: c.req.header('cf-connecting-ip') ?? null, userAgent: c.req.header('user-agent')?.slice(0, 200) ?? null },
        });
      }
      return { events, message: form.settings.successMessage ?? 'Thank you! We will be in touch shortly.', due: (record.first_response_due as string | undefined) ?? null, statusToken: form.object_key === 'ticket' ? ((await tx.one<{ t: string }>(`select share_token as t from tickets where tenant_id = $1 and id = $2`, [route.tenant_id, record.id]))?.t ?? null) : null };
    });
    await enqueue(c.env, safeCtx(c), eventJobs(route.tenant_id, null, result.events));
    if (result.due) await noteReminder(c.env, result.due);
    return c.json({ ok: true, message: result.message, ...(result.statusToken ? { statusUrl: `/t/${result.statusToken}` } : {}) }, 201);
  })

  // ---------------------------------------------------------------------------------------------
  // Signed file links (attachments shown in <img>/<a> tags; see services/files.ts)
  // ---------------------------------------------------------------------------------------------
  .get('/files/:tenant/:id', async (c) => {
    const { tenant, id } = c.req.param();
    if (!/^[0-9a-f-]{36}$/i.test(tenant) || !/^[0-9a-f-]{36}$/i.test(id)) throw notFound();
    if (!(await verifyFileLink(c.env, tenant, id, c.req.query()))) throw new ApiError(403, 'link_expired', 'This file link has expired. Reload the page to get a new one.');
    if (!c.env.FILES) throw notFound();
    const f = await c.var.db.tx({ tenantId: tenant, readOnly: true }, (tx) =>
      tx.one<{ name: string; content_type: string; size_bytes: string; storage_key: string }>(`select name, content_type, size_bytes, storage_key from files where tenant_id = $1 and id = $2 and deleted_at is null`, [tenant, id]),
    );
    if (!f) throw notFound();
    const obj = await c.env.FILES.get(f.storage_key);
    if (!obj) throw notFound();
    const h = fileHeaders(f, c.req.query('d') === '1');
    h['cross-origin-resource-policy'] = 'same-origin';
    h['x-robots-tag'] = 'noindex';
    return new Response(obj.body, { headers: h });
  })

  // ---------------------------------------------------------------------------------------------
  // Shared quotes: customers view and accept/decline without an account
  // ---------------------------------------------------------------------------------------------
  .get('/quotes/:token', async (c) => {
    const route = await resolveRoute(c, 'quote', c.req.param('token'));
    const out = await c.var.db.tx({ tenantId: route.tenant_id, readOnly: true }, async (tx) => {
      const ctx = await systemCtx(c, tx, route.tenant_id);
      const q = await getQuote(ctx, route.target_id);
      const { quote } = q;
      // only customer-facing fields leave the building
      return {
        quote: {
          name: quote.name, quote_number: quote.quote_number, status: quote.status, currency: quote.currency, valid_until: quote.valid_until,
          subtotal: quote.subtotal, discount_total: quote.discount_total, tax_total: quote.tax_total, grand_total: quote.grand_total,
          terms: quote.terms, notes: quote.notes, bill_to: quote.bill_to, accepted_at: quote.accepted_at, accepted_by: quote.accepted_by, created_at: quote.created_at,
        },
        lines: q.lines.map(({ id: _i, productId: _p, ...l }) => l),
        account: q.account ? { name: q.account.name, billing_address: q.account.billing_address ?? null } : null,
        contact: q.contact ? { name: q.contact.name } : null,
        company: q.company,
      };
    });
    c.header('cache-control', 'no-store');
    c.header('x-robots-tag', 'noindex');
    return c.json(out);
  })
  .post('/quotes/:token/respond', async (c) => {
    const route = await resolveRoute(c, 'quote', c.req.param('token'));
    const b = z.object({ accept: z.boolean(), name: z.string().trim().min(2).max(120), comment: z.string().max(2000).nullish() }).parse(await c.req.json());
    const events = await c.var.db.tx({ tenantId: route.tenant_id }, async (tx) => {
      const ctx = await systemCtx(c, tx, route.tenant_id);
      return respondToQuote(ctx, route.target_id, b.accept, b.name, b.comment ?? null);
    });
    await enqueue(c.env, safeCtx(c), eventJobs(route.tenant_id, null, events));
    return c.json({ ok: true, status: b.accept ? 'accepted' : 'rejected' });
  })

  // ---------------------------------------------------------------------------------------------
  // Customer links: delivery confirmation, installation sign-off, complaint status
  // ---------------------------------------------------------------------------------------------
  .get('/jobs/:kind/:token', async (c) => {
    const kind = z.enum(['shipment', 'installation']).parse(c.req.param('kind'));
    const route = await resolveRoute(c, kind, c.req.param('token'));
    const out = await c.var.db.tx({ tenantId: route.tenant_id, readOnly: true }, async (tx) => publicJob(await systemCtx(c, tx, route.tenant_id), kind, route.target_id));
    c.header('cache-control', 'no-store');
    c.header('x-robots-tag', 'noindex');
    return c.json(out);
  })
  .post('/jobs/:kind/:token/confirm', async (c) => {
    const kind = z.enum(['shipment', 'installation']).parse(c.req.param('kind'));
    const route = await resolveRoute(c, kind, c.req.param('token'));
    const b = z
      .object({
        name: z.string().trim().min(2).max(120),
        rating: z.number().int().min(1).max(5).nullish(),
        feedback: z.string().trim().max(2000).nullish(),
        signature: z.string().max(800_000).nullish(),
      })
      .parse(await c.req.json());
    const events = await c.var.db.tx({ tenantId: route.tenant_id }, async (tx) => confirmByCustomer(await systemCtx(c, tx, route.tenant_id), c.env, kind, route.target_id, b));
    await enqueue(c.env, safeCtx(c), eventJobs(route.tenant_id, null, events));
    return c.json({ ok: true });
  })
  // ---------------------------------------------------------------------------------------------
  // Client project portal and public product roadmap
  // ---------------------------------------------------------------------------------------------
  .get('/portal/:token', async (c) => {
    const route = await resolveRoute(c, 'portal', c.req.param('token'));
    const out = await c.var.db.tx({ tenantId: route.tenant_id, readOnly: true }, (tx) => portalView(tx, route.tenant_id, route.target_id));
    c.header('cache-control', 'no-store');
    c.header('x-robots-tag', 'noindex');
    return c.json(out);
  })
  .post('/portal/:token/change-requests/:cid', async (c) => {
    const route = await resolveRoute(c, 'portal', c.req.param('token'));
    if (!takeToken(`portal:${route.target_id}:${c.req.header('cf-connecting-ip') ?? ''}`, 10).ok) throw new ApiError(429, 'rate_limited', 'Too many requests; try again in a minute');
    const cid = z.string().uuid().parse(c.req.param('cid'));
    const b = z.object({ decision: z.enum(['approve', 'reject']), name: z.string().trim().min(2).max(120), note: z.string().trim().max(2000).nullish() }).parse(await c.req.json());
    const r = await c.var.db.tx({ tenantId: route.tenant_id }, (tx) => portalDecide(tx, route.tenant_id, route.target_id, cid, b));
    return c.json(r);
  })
  .get('/roadmap/:token', async (c) => {
    const route = await resolveRoute(c, 'roadmap', c.req.param('token'));
    const out = await c.var.db.tx({ tenantId: route.tenant_id, readOnly: true }, (tx) => publicRoadmap(tx, route.tenant_id, route.target_id));
    c.header('cache-control', 'no-store');
    return c.json(out);
  })
  .post('/roadmap/:token/requests', async (c) => {
    const route = await resolveRoute(c, 'roadmap', c.req.param('token'));
    // a few requests a minute per link and address is plenty for a person
    if (!takeToken(`roadmap:${route.target_id}:${c.req.header('cf-connecting-ip') ?? ''}`, 5).ok) throw new ApiError(429, 'rate_limited', 'Too many requests; try again in a minute');
    const b = z.object({ title: z.string().trim().min(3).max(300), description: z.string().trim().max(5000).nullish(), name: z.string().trim().min(2).max(120), email: z.string().trim().email().max(200).nullish() }).parse(await c.req.json());
    await c.var.db.tx({ tenantId: route.tenant_id }, (tx) => publicRequest(tx, route.tenant_id, route.target_id, b));
    return c.json({ ok: true }, 201);
  })
  .get('/tickets/:token', async (c) => {
    const route = await resolveRoute(c, 'ticket', c.req.param('token'));
    const out = await c.var.db.tx({ tenantId: route.tenant_id, readOnly: true }, async (tx) => publicTicket(await systemCtx(c, tx, route.tenant_id), route.target_id));
    c.header('cache-control', 'no-store');
    c.header('x-robots-tag', 'noindex');
    return c.json(out);
  })
  .post('/tickets/:token', async (c) => {
    const route = await resolveRoute(c, 'ticket', c.req.param('token'));
    const b = z
      .object({ message: z.string().trim().max(4000).nullish(), rating: z.number().int().min(1).max(5).nullish(), comment: z.string().trim().max(2000).nullish() })
      .refine((x) => !!x.message || !!x.rating, { message: 'Write a message or give a rating' })
      .parse(await c.req.json());
    const events = await c.var.db.tx({ tenantId: route.tenant_id }, async (tx) => customerReply(await systemCtx(c, tx, route.tenant_id), route.target_id, b));
    await enqueue(c.env, safeCtx(c), eventJobs(route.tenant_id, null, events));
    return c.json({ ok: true });
  })

  // ---------------------------------------------------------------------------------------------
  // Inbound channel webhooks (WhatsApp Cloud API, email relays, generic JSON)
  // ---------------------------------------------------------------------------------------------
  .get('/inbound/:key', async (c) => {
    // Meta webhook verification handshake
    const route = await resolveRoute(c, 'channel', c.req.param('key'));
    const acc = await loadChannel(c, route.tenant_id, route.target_id);
    const mode = c.req.query('hub.mode');
    const token = c.req.query('hub.verify_token');
    const expected = await webhookVerifyToken(c.env, acc);
    if (mode === 'subscribe' && expected && token === expected) return c.text(c.req.query('hub.challenge') ?? '');
    throw new ApiError(403, 'forbidden', 'Verification failed');
  })
  .post('/inbound/:key', async (c) => {
    const route = await resolveRoute(c, 'channel', c.req.param('key'));
    const acc = await loadChannel(c, route.tenant_id, route.target_id);
    const raw = await c.req.text();
    if (raw.length > 512_000) throw badRequest('Payload too large');
    if ((acc.channel === 'whatsapp' || acc.channel === 'instagram') && !(await verifyMetaSignature(c.env, acc, raw, c.req.header('x-hub-signature-256') ?? null))) {
      throw new ApiError(401, 'bad_signature', 'Invalid signature');
    }
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw badRequest('Expected JSON');
    }
    await enqueue(c.env, safeCtx(c), await splitByNumber(c, route.tenant_id, acc, payload));
    return c.json({ ok: true });
  })
  // Resend delivery events (bounces/complaints) → auto-suppress the address for the workspace
  .post('/webhooks/resend', async (c) => {
    const raw = await c.req.text();
    if (raw.length > 512_000) throw badRequest('Payload too large');
    try {
      const r = await ingestResendEvent(c.env, c.var.db, { id: c.req.header('svix-id') ?? null, timestamp: c.req.header('svix-timestamp') ?? null, signature: c.req.header('svix-signature') ?? null }, raw);
      if (!r.ok) return c.json({ ok: false }, 503);
      return c.json({ ok: true });
    } catch {
      throw new ApiError(401, 'bad_signature', 'Invalid signature');
    }
  });

export async function resolveRoute(c: { var: AppEnv['Variables'] }, kind: 'form' | 'channel' | 'quote' | 'shipment' | 'installation' | 'ticket' | 'integration' | 'meta_page' | 'privacy' | 'privacy_request' | 'campaign' | 'dashboard' | 'portal' | 'roadmap' | 'dealer' | 'kb' | 'repo' | 'github_app', key: string) {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(key)) throw notFound();
  const rows = await c.var.db.platform<{ tenant_id: string; target_id: string; tenant_status: string }>(`select * from app.resolve_public_route($1, $2)`, [kind, key]);
  const r = rows[0];
  if (!r || r.tenant_status !== 'active') throw notFound();
  return r;
}

/**
 * Meta sends every number's messages to the app's one callback URL. Each change carries the number it
 * was sent to (metadata.phone_number_id): it goes to the WhatsApp channel with that number, so a
 * second (third…) number's chats are its own and replies leave from the number the customer wrote to.
 */
export async function splitByNumber(c: { var: AppEnv['Variables'] }, tenantId: string, acc: ChannelAccount, payload: unknown) {
  type Change = { value?: { metadata?: { phone_number_id?: string } } };
  type Entry = { changes?: Change[] } & Record<string, unknown>;
  const p = payload as { object?: string; entry?: Entry[] } | null;
  const one = [{ type: 'message.inbound' as const, tenantId, channelAccountId: acc.id, payload }];
  if (acc.channel !== 'whatsapp' || !Array.isArray(p?.entry)) return one;
  const ids = new Set(p.entry.flatMap((e) => (e.changes ?? []).map((ch) => ch.value?.metadata?.phone_number_id).filter((x): x is string => !!x)));
  if (!ids.size || (ids.size === 1 && ids.has(String((acc.config as { phoneNumberId?: string }).phoneNumberId ?? '')))) return one;
  const accounts = await c.var.db.tx({ tenantId, readOnly: true }, (tx) =>
    tx.query<{ id: string; pid: string }>(`select id, config ->> 'phoneNumberId' as pid from channel_accounts where tenant_id = $1 and channel = 'whatsapp' and status = 'active' and config ->> 'phoneNumberId' = any($2::text[])`, [tenantId, [...ids]]),
  );
  const byPid = new Map(accounts.map((a) => [a.pid, a.id]));
  // one payload per channel, holding only that number's changes; unknown numbers stay with the URL's channel
  const groups = new Map<string, Entry[]>();
  for (const e of p.entry) {
    for (const ch of e.changes ?? []) {
      const target = byPid.get(ch.value?.metadata?.phone_number_id ?? '') ?? acc.id;
      const list = groups.get(target) ?? [];
      list.push({ ...e, changes: [ch] });
      groups.set(target, list);
    }
  }
  return [...groups].map(([channelAccountId, entry]) => ({ type: 'message.inbound' as const, tenantId, channelAccountId, payload: { ...p, entry } }));
}

async function loadChannel(c: { var: AppEnv['Variables'] }, tenantId: string, id: string) {
  const acc = await c.var.db.tx({ tenantId, readOnly: true }, (tx) => tx.one<ChannelAccount>(`select * from channel_accounts where tenant_id = $1 and id = $2 and status = 'active'`, [tenantId, id]));
  if (!acc) throw notFound();
  return acc;
}

export function safeCtx(c: { executionCtx: { waitUntil(p: Promise<unknown>): void } }): { waitUntil(p: Promise<unknown>): void } | null {
  try {
    return c.executionCtx;
  } catch {
    return null;
  }
}

