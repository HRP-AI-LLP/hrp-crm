/**
 * Configurable voice models for Parth / the assistant. Each row in voice_providers is one account /
 * key for a text-to-speech (tts) or speech-to-text (stt) provider; several can be configured and are
 * tried in priority order as fallback. Secret keys are encrypted with DATA_ENCRYPTION_KEY. The
 * browser Web Speech API stays as the free client-side fallback when none is configured or all fail.
 */
import { z } from 'zod';
import type { Env } from '../env';
import { decryptSecret, encryptSecret } from '../lib/crypto';
import { canVoice } from './system';
import { badRequest, notFound, forbidden } from '../lib/errors';
import type { RecordCtx } from './records';

type MetaField = { name: string; label: string; placeholder?: string };
type Prov = { label: string; madeInIndia?: boolean; meta: MetaField[] };

// provider registries (the secret API key is always one field; meta holds non-secret knobs)
export const TTS_PROVIDERS: Record<string, Prov> = {
  elevenlabs: { label: 'ElevenLabs', meta: [{ name: 'voice', label: 'Voice ID', placeholder: 'e.g. 21m00Tcm4TlvDq8ikWAM' }, { name: 'model', label: 'Model', placeholder: 'eleven_multilingual_v2' }] },
  openai: { label: 'OpenAI TTS', meta: [{ name: 'voice', label: 'Voice', placeholder: 'alloy' }, { name: 'model', label: 'Model', placeholder: 'tts-1 / gpt-4o-mini-tts' }, { name: 'base_url', label: 'Base URL', placeholder: 'https://api.openai.com' }] },
  google: { label: 'Google Cloud TTS', meta: [{ name: 'voice', label: 'Voice name', placeholder: 'en-IN-Neural2-A' }, { name: 'language_code', label: 'Language', placeholder: 'en-IN' }] },
  azure: { label: 'Azure Speech (TTS)', meta: [{ name: 'region', label: 'Region', placeholder: 'centralindia' }, { name: 'voice', label: 'Voice', placeholder: 'en-IN-NeerjaNeural' }] },
  amazon: { label: 'Amazon Polly', meta: [{ name: 'region', label: 'Region', placeholder: 'ap-south-1' }, { name: 'voice', label: 'Voice', placeholder: 'Kajal' }, { name: 'secret_key', label: 'Secret access key' }] },
  sarvam: { label: 'Sarvam AI (India)', madeInIndia: true, meta: [{ name: 'language_code', label: 'Language', placeholder: 'en-IN / hi-IN' }, { name: 'voice', label: 'Speaker', placeholder: 'meera' }, { name: 'model', label: 'Model', placeholder: 'bulbul:v1' }] },
  huggingface: { label: 'Hugging Face (open source)', meta: [{ name: 'model', label: 'TTS model', placeholder: 'facebook/mms-tts-eng' }] },
  openai_compatible: { label: 'OpenAI-compatible / self-hosted', meta: [{ name: 'base_url', label: 'Base URL (no /v1 — added for you)', placeholder: 'https://your-host' }, { name: 'model', label: 'Model', placeholder: 'tts-1' }, { name: 'voice', label: 'Voice', placeholder: 'alloy' }] },
};
export const STT_PROVIDERS: Record<string, Prov> = {
  openai: { label: 'OpenAI Whisper', meta: [{ name: 'model', label: 'Model', placeholder: 'whisper-1 / gpt-4o-transcribe' }, { name: 'base_url', label: 'Base URL', placeholder: 'https://api.openai.com' }] },
  deepgram: { label: 'Deepgram', meta: [{ name: 'model', label: 'Model', placeholder: 'nova-2' }, { name: 'language', label: 'Language', placeholder: 'en-IN / hi' }] },
  google: { label: 'Google Cloud STT', meta: [{ name: 'language', label: 'Language', placeholder: 'en-IN' }] },
  azure: { label: 'Azure Speech (STT)', meta: [{ name: 'region', label: 'Region', placeholder: 'centralindia' }, { name: 'language', label: 'Language', placeholder: 'en-IN' }] },
  sarvam: { label: 'Sarvam AI (India)', madeInIndia: true, meta: [{ name: 'model', label: 'Model', placeholder: 'saarika:v2' }, { name: 'language', label: 'Language', placeholder: 'en-IN / hi-IN' }] },
  huggingface: { label: 'Hugging Face (open source)', meta: [{ name: 'model', label: 'ASR model', placeholder: 'openai/whisper-large-v3' }, { name: 'language', label: 'Language', placeholder: 'en-IN' }] },
  openai_compatible: { label: 'OpenAI-compatible / self-hosted (Whisper)', meta: [{ name: 'base_url', label: 'Base URL (no /v1 — added for you)', placeholder: 'https://your-host' }, { name: 'model', label: 'Model', placeholder: 'whisper-1' }] },
};

export function voiceRegistry() {
  const map = (r: Record<string, Prov>) => Object.entries(r).map(([key, p]) => ({ key, label: p.label, madeInIndia: !!p.madeInIndia, meta: p.meta }));
  return { tts: map(TTS_PROVIDERS), stt: map(STT_PROVIDERS), free: { tts: 'Browser speech (free, on-device)', stt: 'Browser recognition (free, on-device)' } };
}

export const providerSchema = z.object({
  kind: z.enum(['tts', 'stt']),
  provider: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(80),
  key: z.string().trim().min(1).max(8000),
  meta: z.record(z.string(), z.string()).default({}),
  priority: z.number().int().min(0).max(10000).optional(),
  enabled: z.boolean().optional(),
  local: z.boolean().optional(),
});
export const providerPatchSchema = z.object({ label: z.string().trim().min(1).max(80).optional(), enabled: z.boolean().optional(), priority: z.number().int().min(0).max(10000).optional(), meta: z.record(z.string(), z.string()).optional(), key: z.string().trim().min(1).max(8000).optional(), local: z.boolean().optional() });

type Row = { id: string; kind: string; provider: string; label: string; auth_enc: string | null; meta: Record<string, string>; priority: number; enabled: boolean; local: boolean; status: string; status_note: string | null; created_at: string };
const mask = (r: Row) => ({ id: r.id, kind: r.kind, provider: r.provider, label: r.label, meta: r.meta ?? {}, priority: r.priority, enabled: r.enabled, local: r.local, status: r.status, statusNote: r.status_note, createdAt: r.created_at });

export async function listVoiceProviders(ctx: RecordCtx) {
  const rows = await ctx.tx.query<Row>(`select * from voice_providers where tenant_id = $1 order by kind, local desc, priority, created_at`, [ctx.tenantId]);
  return { items: rows.map(mask), registry: voiceRegistry() };
}

export async function createVoiceProvider(ctx: RecordCtx, env: Env, input: z.infer<typeof providerSchema>) {
  const reg = input.kind === 'tts' ? TTS_PROVIDERS : STT_PROVIDERS;
  if (!reg[input.provider]) throw badRequest(`Unknown ${input.kind} provider`);
  if (!env.DATA_ENCRYPTION_KEY) throw badRequest('Secret storage is not configured on this server (DATA_ENCRYPTION_KEY).');
  const secret: Record<string, string> = { key: input.key };
  // a couple of providers need a second secret (kept here, not in clear meta)
  if (input.meta.secret_key) { secret.secret_key = input.meta.secret_key; delete input.meta.secret_key; }
  const authEnc = await encryptSecret(env.DATA_ENCRYPTION_KEY, JSON.stringify(secret), ctx.tenantId);
  const r = await ctx.tx.one<Row>(
    `insert into voice_providers (tenant_id, kind, provider, label, auth_enc, meta, priority, enabled, local) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning *`,
    [ctx.tenantId, input.kind, input.provider, input.label.trim(), authEnc, JSON.stringify(input.meta), input.priority ?? 100, input.enabled ?? true, input.local ?? false],
  );
  return mask(r!);
}

export async function updateVoiceProvider(ctx: RecordCtx, env: Env, id: string, input: z.infer<typeof providerPatchSchema>) {
  const cur = await ctx.tx.one<Row>(`select * from voice_providers where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  if (!cur) throw notFound('Voice provider not found');
  let authEnc = cur.auth_enc;
  if (input.key && env.DATA_ENCRYPTION_KEY) authEnc = await encryptSecret(env.DATA_ENCRYPTION_KEY, JSON.stringify({ key: input.key }), ctx.tenantId);
  const meta = input.meta ? { ...cur.meta, ...input.meta } : cur.meta;
  const r = await ctx.tx.one<Row>(
    `update voice_providers set label = coalesce($3, label), enabled = coalesce($4, enabled), priority = coalesce($5, priority), meta = $6, auth_enc = $7, local = coalesce($8, local), updated_at = now() where tenant_id = $1 and id = $2 returning *`,
    [ctx.tenantId, id, input.label ?? null, input.enabled ?? null, input.priority ?? null, JSON.stringify(meta), authEnc, input.local ?? null],
  );
  return mask(r!);
}

export async function deleteVoiceProvider(ctx: RecordCtx, id: string) {
  await ctx.tx.query(`delete from voice_providers where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  return { ok: true };
}

/* ───────────────── base64 helpers (Workers) ───────────────── */
function b64enc(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function b64dec(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const xml = (t: string) => t.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

async function secretOf(env: Env, tenantId: string, r: Row): Promise<Record<string, string>> {
  if (!r.auth_enc || !env.DATA_ENCRYPTION_KEY) throw new Error('no key stored');
  return JSON.parse(await decryptSecret(env.DATA_ENCRYPTION_KEY, r.auth_enc, tenantId));
}
async function mark(ctx: RecordCtx, id: string, status: 'ok' | 'error', note: string | null) {
  try { await ctx.tx.query(`update voice_providers set status = $3, status_note = $4, updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, id, status, note?.slice(0, 1000) ?? null]); } catch { /* best effort */ }
}

/* ───────────────── TTS ───────────────── */
export async function synthesize(ctx: RecordCtx, env: Env, input: { text: string; lang?: string }): Promise<{ provider: string; audio: ArrayBuffer; contentType: string }> {
  if (!canVoice(ctx.principal, 'tts')) throw forbidden('Text-to-speech is not enabled for your account.');
  const rows = await ctx.tx.query<Row>(`select * from voice_providers where tenant_id = $1 and kind = 'tts' and enabled order by local desc, priority, created_at`, [ctx.tenantId]);
  if (!rows.length) throw badRequest('NO_PROVIDER');
  const errs: string[] = [];
  for (const r of rows) {
    try {
      const sec = await secretOf(env, ctx.tenantId, r);
      const out = await ttsCall(r.provider, sec, r.meta ?? {}, input);
      await mark(ctx, r.id, 'ok', null);
      return { provider: r.provider, ...out };
    } catch (e) {
      errs.push(`${r.label}: ${(e as Error).message}`);
      await mark(ctx, r.id, 'error', (e as Error).message);
    }
  }
  throw badRequest(`All voice-output models failed — ${errs.join(' | ')}`);
}

async function ttsCall(provider: string, sec: Record<string, string>, meta: Record<string, string>, input: { text: string; lang?: string }): Promise<{ audio: ArrayBuffer; contentType: string }> {
  const key = sec.key ?? '';
  const text = input.text.slice(0, 5000);
  const lang = meta.language_code || input.lang || 'en-IN';
  if (provider === 'elevenlabs') {
    const voice = meta.voice || '21m00Tcm4TlvDq8ikWAM';
    const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}`, { method: 'POST', headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' }, body: JSON.stringify({ text, model_id: meta.model || 'eleven_multilingual_v2' }) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return { audio: await res.arrayBuffer(), contentType: 'audio/mpeg' };
  }
  if (provider === 'openai' || provider === 'openai_compatible') {
    const base = (meta.base_url || (provider === 'openai' ? 'https://api.openai.com' : '')).replace(/\/+$/, '');
    if (!base) throw new Error('base_url is required for a self-hosted endpoint');
    const res = await fetch(`${base}/v1/audio/speech`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: meta.model || 'tts-1', voice: meta.voice || 'alloy', input: text, response_format: 'mp3' }) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return { audio: await res.arrayBuffer(), contentType: 'audio/mpeg' };
  }
  if (provider === 'google') {
    const res = await fetch(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(key)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ input: { text }, voice: { languageCode: lang, ...(meta.voice ? { name: meta.voice } : {}) }, audioConfig: { audioEncoding: 'MP3' } }) });
    const j = (await res.json().catch(() => ({}))) as { audioContent?: string; error?: { message?: string } };
    if (!res.ok || !j.audioContent) throw new Error(j.error?.message || `HTTP ${res.status}`);
    return { audio: b64dec(j.audioContent).buffer as ArrayBuffer, contentType: 'audio/mpeg' };
  }
  if (provider === 'azure') {
    const region = meta.region;
    if (!region) throw new Error('region required');
    const voice = meta.voice || 'en-IN-NeerjaNeural';
    const ssml = `<speak version='1.0' xml:lang='${lang}'><voice name='${voice}'>${xml(text)}</voice></speak>`;
    const res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, { method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'SanchalanOS' }, body: ssml });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return { audio: await res.arrayBuffer(), contentType: 'audio/mpeg' };
  }
  if (provider === 'sarvam') {
    const res = await fetch('https://api.sarvam.ai/text-to-speech', { method: 'POST', headers: { 'api-subscription-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ inputs: [text], target_language_code: lang, speaker: meta.voice || 'meera', model: meta.model || 'bulbul:v1' }) });
    const j = (await res.json().catch(() => ({}))) as { audios?: string[]; error?: string };
    const a0 = j.audios?.[0];
    if (!res.ok || !a0) throw new Error(j.error || `HTTP ${res.status}`);
    return { audio: b64dec(a0).buffer as ArrayBuffer, contentType: 'audio/wav' };
  }
  if (provider === 'huggingface') {
    const model = meta.model || 'facebook/mms-tts-eng';
    const res = await fetch(`https://api-inference.huggingface.co/models/${model}`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify({ inputs: text }) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const ct = res.headers.get('content-type') || '';
    return { audio: await res.arrayBuffer(), contentType: ct.startsWith('audio') ? ct : 'audio/flac' };
  }
  if (provider === 'amazon') throw new Error('Amazon Polly uses SigV4 signing — configure via a proxy key; not called directly');
  throw new Error(`Unknown TTS provider ${provider}`);
}

/* ───────────────── STT ───────────────── */
export async function transcribe(ctx: RecordCtx, env: Env, input: { audio: ArrayBuffer; contentType: string; lang?: string }): Promise<{ provider: string; text: string }> {
  if (!canVoice(ctx.principal, 'stt')) throw forbidden('Speech-to-text is not enabled for your account.');
  const rows = await ctx.tx.query<Row>(`select * from voice_providers where tenant_id = $1 and kind = 'stt' and enabled order by local desc, priority, created_at`, [ctx.tenantId]);
  if (!rows.length) throw badRequest('NO_PROVIDER');
  const errs: string[] = [];
  for (const r of rows) {
    try {
      const sec = await secretOf(env, ctx.tenantId, r);
      const text = (await sttCall(r.provider, sec, r.meta ?? {}, input)).trim();
      await mark(ctx, r.id, 'ok', null);
      return { provider: r.provider, text };
    } catch (e) {
      errs.push(`${r.label}: ${(e as Error).message}`);
      await mark(ctx, r.id, 'error', (e as Error).message);
    }
  }
  throw badRequest(`All voice-input models failed — ${errs.join(' | ')}`);
}

async function sttCall(provider: string, sec: Record<string, string>, meta: Record<string, string>, input: { audio: ArrayBuffer; contentType: string; lang?: string }): Promise<string> {
  const key = sec.key ?? '';
  // '' => let the provider auto-detect the spoken language (Whisper, Sarvam saarika, Deepgram, HF).
  // A provider configured with a fixed language (meta.language) still wins; a caller 'auto' means detect.
  const lang = meta.language || (input.lang && input.lang !== 'auto' ? input.lang : '');
  const blob = new Blob([input.audio], { type: input.contentType || 'audio/webm' });
  if (provider === 'openai' || provider === 'openai_compatible') {
    const base = (meta.base_url || (provider === 'openai' ? 'https://api.openai.com' : '')).replace(/\/+$/, '');
    if (!base) throw new Error('base_url is required for a self-hosted endpoint');
    const fd = new FormData();
    fd.append('file', blob, 'audio.webm');
    fd.append('model', meta.model || 'whisper-1');
    const res = await fetch(`${base}/v1/audio/transcriptions`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: fd });
    const j = (await res.json().catch(() => ({}))) as { text?: string; error?: { message?: string } };
    if (!res.ok) throw new Error(j.error?.message || `HTTP ${res.status}`);
    return j.text || '';
  }
  if (provider === 'deepgram') {
    const qs = new URLSearchParams({ model: meta.model || 'nova-2', smart_format: 'true' });
    if (lang) qs.set('language', lang); else qs.set('detect_language', 'true');
    const res = await fetch(`https://api.deepgram.com/v1/listen?${qs}`, { method: 'POST', headers: { Authorization: `Token ${key}`, 'Content-Type': input.contentType || 'audio/webm' }, body: input.audio });
    const j = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(j?.err_msg || j?.error || `HTTP ${res.status}`);
    return j?.results?.channels?.[0]?.alternatives?.[0]?.transcript || '';
  }
  if (provider === 'google') {
    const res = await fetch(`https://speech.googleapis.com/v1/speech:recognize?key=${encodeURIComponent(key)}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: { languageCode: lang || 'en-IN', encoding: 'WEBM_OPUS', sampleRateHertz: 48000, enableAutomaticPunctuation: true }, audio: { content: b64enc(new Uint8Array(input.audio)) } }) });
    const j = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) throw new Error(j?.error?.message || `HTTP ${res.status}`);
    return (j?.results || []).map((r: any) => r?.alternatives?.[0]?.transcript || '').join(' ').trim();
  }
  if (provider === 'azure') {
    const region = meta.region;
    if (!region) throw new Error('region required');
    const res = await fetch(`https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(lang || 'en-IN')}`, { method: 'POST', headers: { 'Ocp-Apim-Subscription-Key': key, 'Content-Type': input.contentType || 'audio/webm; codecs=opus', Accept: 'application/json' }, body: input.audio });
    const j = (await res.json().catch(() => ({}))) as { DisplayText?: string; RecognitionStatus?: string };
    if (!res.ok) throw new Error(`HTTP ${res.status} ${j.RecognitionStatus || ''}`);
    return j.DisplayText || '';
  }
  if (provider === 'sarvam') {
    const fd = new FormData();
    fd.append('file', blob, 'audio.webm');
    fd.append('model', meta.model || 'saarika:v2');
    fd.append('language_code', lang || 'unknown'); // 'unknown' => Sarvam auto-detects the language
    const res = await fetch('https://api.sarvam.ai/speech-to-text', { method: 'POST', headers: { 'api-subscription-key': key }, body: fd });
    const j = (await res.json().catch(() => ({}))) as { transcript?: string; error?: string };
    if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
    return j.transcript || '';
  }
  if (provider === 'huggingface') {
    const model = meta.model || 'openai/whisper-large-v3';
    const res = await fetch(`https://api-inference.huggingface.co/models/${model}`, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': input.contentType || 'audio/webm' }, body: input.audio });
    const j = (await res.json().catch(() => ({}))) as { text?: string; error?: string };
    if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
    return j.text || '';
  }
  throw new Error(`Unknown STT provider ${provider}`);
}
