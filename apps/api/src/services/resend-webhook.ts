/**
 * Resend delivery-event webhook → auto-suppression. Resend (via Svix) posts email.bounced and
 * email.complained events to /api/public/webhooks/resend. A hard bounce or a spam complaint adds the
 * recipient to the do-not-contact list, so later sends skip it — which is what actually protects a
 * sending domain's reputation and deliverability.
 *
 * The event is attributed to a workspace by the `tenant` tag we attach on every tenant send
 * (channels.ts). The Svix signature is the trust gate: only Resend can produce it, and the tag is a
 * value we set ourselves, so it is safe to act on.
 */
import { timingSafeEqual } from '../lib/crypto';
import type { Db } from '../lib/db';
import type { Env } from '../env';
import { addressKey } from './privacy';

/** Verify a Svix/Resend webhook signature over `${id}.${timestamp}.${body}`. */
async function svixVerify(secret: string, id: string, timestamp: string, body: string, signatureHeader: string): Promise<boolean> {
  const raw = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  let keyBytes: Uint8Array;
  try {
    keyBytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const keyBuf = keyBytes.buffer.slice(keyBytes.byteOffset, keyBytes.byteOffset + keyBytes.byteLength) as ArrayBuffer;
  const key = await crypto.subtle.importKey('raw', keyBuf, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const dataBuf = new TextEncoder().encode(`${id}.${timestamp}.${body}`);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, dataBuf.buffer.slice(dataBuf.byteOffset, dataBuf.byteOffset + dataBuf.byteLength) as ArrayBuffer));
  let bin = '';
  for (const b of mac) bin += String.fromCharCode(b);
  const expected = btoa(bin);
  // header is a space-separated list of "v1,<base64sig>" entries
  return signatureHeader.split(' ').some((part) => {
    const sig = part.includes(',') ? part.slice(part.indexOf(',') + 1) : part;
    return !!sig && timingSafeEqual(sig, expected);
  });
}

type ResendEvent = {
  type?: string;
  data?: {
    to?: string | string[];
    email?: string;
    tags?: { name?: string; value?: string }[] | Record<string, string>;
    bounce?: { type?: string; subType?: string };
  };
};

function tagValue(tags: { name?: string; value?: string }[] | Record<string, string> | undefined, name: string): string | null {
  if (!tags) return null;
  if (Array.isArray(tags)) return tags.find((t) => t.name === name)?.value ?? null;
  return tags[name] ?? null;
}

export interface ResendIngestResult {
  ok: boolean;
  ignored?: string;
  suppressed?: { tenantId: string; email: string; reason: 'bounce' | 'complaint' };
}

/**
 * Verify and process one Resend webhook delivery. Throws only on a bad signature (so the route can
 * answer 401); an event we don't act on returns ok with a reason.
 */
export async function ingestResendEvent(env: Env, db: Db, headers: { id: string | null; timestamp: string | null; signature: string | null }, rawBody: string): Promise<ResendIngestResult> {
  const secret = env.RESEND_WEBHOOK_SECRET;
  if (!secret) return { ok: false, ignored: 'webhook not configured' };
  if (!headers.id || !headers.timestamp || !headers.signature) throw new Error('missing signature headers');
  if (!(await svixVerify(secret, headers.id, headers.timestamp, rawBody, headers.signature))) throw new Error('bad signature');

  let evt: ResendEvent;
  try {
    evt = JSON.parse(rawBody) as ResendEvent;
  } catch {
    return { ok: true, ignored: 'unparseable body' };
  }
  const reason: 'bounce' | 'complaint' | null = evt.type === 'email.complained' ? 'complaint' : evt.type === 'email.bounced' ? 'bounce' : null;
  if (!reason) return { ok: true, ignored: `type ${evt.type ?? '?'}` };

  const data = evt.data ?? {};
  // for a bounce, only a permanent/hard bounce should suppress — transient ones recover
  if (reason === 'bounce') {
    const kind = `${data.bounce?.type ?? ''} ${data.bounce?.subType ?? ''}`.toLowerCase();
    if (kind.trim() && !/(hard|permanent)/.test(kind)) return { ok: true, ignored: `soft bounce (${kind.trim()})` };
  }
  const tenantId = tagValue(data.tags, 'tenant');
  if (!tenantId) return { ok: true, ignored: 'no tenant tag' };
  const recipient = (Array.isArray(data.to) ? data.to[0] : data.to) ?? data.email ?? '';
  const key = addressKey(recipient);
  if (!key) return { ok: true, ignored: 'no recipient' };

  await db.tx({ tenantId }, (tx) =>
    tx.query(
      // already-suppressed addresses stay as they are — never downgrade an opt-out/erasure to a bounce
      `insert into suppressions (tenant_id, channel, address_key, reason, note) values ($1, 'email', $2, $3, $4)
       on conflict (tenant_id, channel, address_key) do nothing`,
      [tenantId, key, reason, `Resend ${reason}`],
    ),
  );
  return { ok: true, suppressed: { tenantId, email: String(recipient).toLowerCase(), reason } };
}
