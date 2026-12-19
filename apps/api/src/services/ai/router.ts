/**
 * Serverless LLM router with ordered fallback and PII-aware routing.
 *
 * Order of attempts for a request:
 *   1. the tenant's own providers (bring-your-own keys, configured by the tenant admin),
 *      in the admin's priority order
 *   2. platform providers, unless the tenant switched platform fallback off:
 *      Workers AI (binding) → Groq → Gemini
 *
 * PII rule: a request flagged `containsPii` only goes to
 *   - tenant providers the admin marked "allow personal data" (their contract, their decision)
 *   - platform providers listed in AI_PII_PROVIDERS (default "workers-ai,groq"). Gemini's free tier
 *     may use prompts to improve Google products, so by default it only sees PII-free prompts.
 * Each attempt has a timeout; 429/5xx/timeouts/invalid JSON fall through to the next provider.
 */
import type { Env } from '../../env';

export type AiTask = 'lead_score' | 'sentiment' | 'summary' | 'email_draft' | 'subject' | 'next_best_action' | 'rag_answer' | 'provider_test' | 'agent' | 'document' | 'sdlc' | 'sdlc_plan' | 'sdlc_clarify' | 'sdlc_document' | 'sdlc_diagram' | 'sdlc_backlog' | 'sdlc_tests' | 'sdlc_review' | 'website_audit';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  task: AiTask;
  /** a finer routing key than task (e.g. "agent:qa") so an admin can pin a specific model; falls back to task */
  route?: string;
  messages: ChatMessage[];
  containsPii: boolean;
  json?: boolean;
  maxTokens?: number;
  temperature?: number;
  /** pictures sent with the last user message (scanned or photographed documents); only vision models get them */
  images?: { mime: 'image/png' | 'image/jpeg' | 'image/webp'; data: string }[];
  /** longer than the default 20 s (reading documents) */
  timeoutMs?: number;
  /**
   * For a json request: a check on the parsed output. If it returns false the response is treated as a
   * provider failure and the next provider is tried — so a model that returns valid-but-empty JSON
   * (e.g. {"epics":[]}) rotates to a better provider instead of being accepted.
   */
  validate?: (parsed: unknown) => boolean;
}

export interface ChatResult {
  text: string;
  provider: string;
  model: string;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
}

type CallResult = Omit<ChatResult, 'provider' | 'model' | 'latencyMs'>;

export interface Provider {
  /** "workers-ai" | "groq" | "gemini" for platform providers, "tenant:<id>" for tenant keys */
  name: string;
  kind: string;
  model: string;
  available: boolean;
  allowPii: boolean;
  tenantOwned: boolean;
  /** Local inference (Ollama / self-hosted). The router tries these before any cloud key. */
  local?: boolean;
  call(req: ChatRequest, signal: AbortSignal): Promise<CallResult>;
}

export type TenantProviderKind = 'openai' | 'anthropic' | 'gemini' | 'groq' | 'openrouter' | 'openai_compatible' | 'ollama' | 'azure' | 'cloudflare' | 'huggingface';

/** Decrypted tenant provider configuration (never leaves the Worker). */
export interface TenantProviderConfig {
  id: string;
  provider: TenantProviderKind;
  model: string;
  baseUrl: string | null;
  apiKey: string;
  allowPii: boolean;
  local?: boolean;
}

export const TENANT_PROVIDER_DEFAULTS: Record<TenantProviderKind, { model: string; baseUrl?: string; label: string }> = {
  openai: { model: 'gpt-4.1-mini', baseUrl: 'https://api.openai.com/v1', label: 'OpenAI' },
  anthropic: { model: 'claude-haiku-5-5', label: 'Anthropic' },
  gemini: { model: 'gemini-2.5-flash', label: 'Google Gemini' },
  groq: { model: 'llama-3.3-70b-versatile', baseUrl: 'https://api.groq.com/openai/v1', label: 'Groq' },
  openrouter: { model: 'openrouter/auto', baseUrl: 'https://openrouter.ai/api/v1', label: 'OpenRouter' },
  openai_compatible: { model: '', label: 'OpenAI-compatible endpoint' },
  ollama: { model: 'llama3.1', baseUrl: 'http://localhost:11434/v1', label: 'Ollama (local)' },
  azure: { model: '', label: 'Azure OpenAI' },
  cloudflare: { model: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Cloudflare Workers AI' },
  huggingface: { model: 'meta-llama/Llama-3.1-8B-Instruct', baseUrl: 'https://router.huggingface.co/v1', label: 'Hugging Face' },
};

export class AiUnavailableError extends Error {
  constructor(public attempts: { provider: string; error: string }[]) {
    super(`All AI providers failed: ${attempts.map((a) => `${a.provider}: ${a.error}`).join('; ') || 'none configured'}`);
  }
}

const TIMEOUT_MS = 20_000;

// ------------------------------------------------------------------------------- adapters
async function httpError(res: Response): Promise<Error> {
  const raw = await res.text().catch(() => '');
  let detail = raw;
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    detail = (typeof j.error === 'object' ? j.error?.message : j.error) ?? j.message ?? raw;
  } catch {
    /* not JSON */
  }
  const hint = res.status === 401 || res.status === 403 ? 'the API key was rejected' : res.status === 404 ? 'model or endpoint not found' : res.status === 429 ? 'rate limit or quota exceeded' : null;
  // provider messages can echo the key; mask anything key-shaped
  const safe = String(detail).slice(0, 160).replace(/(sk|key|Bearer|AIza)[-_A-Za-z0-9]{8,}/g, '***');
  return new Error(`HTTP ${res.status}${hint ? ` (${hint})` : ''}${safe ? `: ${safe}` : ''}`);
}

/** The last user message carries the images (OpenAI-style content parts). */
function withImagesOpenAi(req: ChatRequest) {
  if (!req.images?.length) return req.messages;
  const last = req.messages.map((m) => m.role).lastIndexOf('user');
  return req.messages.map((m, i) =>
    i === last ? { role: m.role, content: [...req.images!.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.data}` } })), { type: 'text', text: m.content }] } : m,
  );
}
function withImagesAnthropic(req: ChatRequest) {
  const msgs = req.messages.filter((m) => m.role !== 'system');
  const last = msgs.map((m) => m.role).lastIndexOf('user');
  return msgs.map((m, i) =>
    i === last && req.images?.length
      ? { role: m.role, content: [...req.images.map((im) => ({ type: 'image', source: { type: 'base64', media_type: im.mime, data: im.data } })), { type: 'text', text: m.content }] }
      : { role: m.role, content: m.content },
  );
}
/** Providers that read pictures: the platform's Workers AI / Groq text models don't. */
const VISION_KINDS = new Set(['openai', 'anthropic', 'gemini', 'openrouter', 'openai_compatible', 'azure', 'huggingface']);

/**
 * Some models (newer Claude models, OpenAI reasoning models) refuse a `temperature` setting with a 400.
 * Try with it, and when the refusal names temperature, send the same request again without it.
 */
async function withoutTemperatureIfRefused(send: (withTemp: boolean) => Promise<Response>): Promise<Response> {
  const res = await send(true);
  if (res.status !== 400) return res;
  const body = await res.clone().text().catch(() => '');
  if (!/temperature/i.test(body)) return res;
  return send(false);
}

function openAiCompatible(baseUrl: string, apiKey: string, model: string, extraHeaders: Record<string, string> = {}) {
  return async (req: ChatRequest, signal: AbortSignal): Promise<CallResult> => {
    const send = (withTemp: boolean) =>
      fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        signal,
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json', ...extraHeaders },
        body: JSON.stringify({
          model,
          messages: withImagesOpenAi(req),
          max_tokens: req.maxTokens ?? 700,
          ...(withTemp ? { temperature: req.temperature ?? 0.2 } : {}),
          ...(req.json ? { response_format: { type: 'json_object' } } : {}),
        }),
      });
    const res = await withoutTemperatureIfRefused(send);
    if (!res.ok) throw await httpError(res);
    const j = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    return { text: j.choices?.[0]?.message?.content ?? '', inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens };
  };
}

function anthropic(apiKey: string, model: string) {
  return async (req: ChatRequest, signal: AbortSignal): Promise<CallResult> => {
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    // Newer Claude models refuse `temperature`; send it only when asked for, and drop it if refused.
    const send = (withTemp: boolean) =>
      fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        signal,
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          max_tokens: req.maxTokens ?? 700,
          ...(withTemp && req.temperature !== undefined ? { temperature: req.temperature } : {}),
          // cache the (large, stable) system prompt so repeated steps/turns reuse it — much faster TTFT and cheaper
          ...(system ? { system: [{ type: 'text', text: req.json ? `${system}\nRespond with a single JSON object only.` : system, cache_control: { type: 'ephemeral' } }] } : {}),
          messages: withImagesAnthropic(req),
        }),
      });
    const res = await withoutTemperatureIfRefused(send);
    if (!res.ok) throw await httpError(res);
    const j = (await res.json()) as { content?: { type: string; text?: string }[]; usage?: { input_tokens?: number; output_tokens?: number } };
    const text = (j.content ?? []).filter((b) => b.type === 'text').map((b) => b.text ?? '').join('');
    return { text, inputTokens: j.usage?.input_tokens, outputTokens: j.usage?.output_tokens };
  };
}

function gemini(apiKey: string, model: string) {
  return async (req: ChatRequest, signal: AbortSignal): Promise<CallResult> => {
    const system = req.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const msgs = req.messages.filter((m) => m.role !== 'system');
    const lastUser = msgs.map((m) => m.role).lastIndexOf('user');
    const contents = msgs.map((m, i) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [...(i === lastUser ? (req.images ?? []).map((im) => ({ inlineData: { mimeType: im.mime, data: im.data } })) : []), { text: m.content }],
    }));
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      signal,
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
        contents,
        generationConfig: { maxOutputTokens: req.maxTokens ?? 700, temperature: req.temperature ?? 0.2, ...(req.json ? { responseMimeType: 'application/json' } : {}) },
      }),
    });
    if (!res.ok) throw await httpError(res);
    const j = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
    return { text: j.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '', inputTokens: j.usageMetadata?.promptTokenCount, outputTokens: j.usageMetadata?.candidatesTokenCount };
  };
}

const AZURE_API_VERSION = '2024-10-21';
/** Azure OpenAI: deployment-based URL and an api-key header; body/response are OpenAI-shaped. */
function azureOpenAi(endpoint: string, apiKey: string, deployment: string) {
  return async (req: ChatRequest, signal: AbortSignal): Promise<CallResult> => {
    const base = endpoint.replace(/\/$/, '');
    const send = (withTemp: boolean) =>
      fetch(`${base}/openai/deployments/${encodeURIComponent(deployment)}/chat/completions?api-version=${AZURE_API_VERSION}`, {
        method: 'POST',
        signal,
        headers: { 'api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          messages: withImagesOpenAi(req),
          max_tokens: req.maxTokens ?? 700,
          ...(withTemp ? { temperature: req.temperature ?? 0.2 } : {}),
          ...(req.json ? { response_format: { type: 'json_object' } } : {}),
        }),
      });
    const res = await withoutTemperatureIfRefused(send);
    if (!res.ok) throw await httpError(res);
    const j = (await res.json()) as { choices?: { message?: { content?: string } }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    return { text: j.choices?.[0]?.message?.content ?? '', inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens };
  };
}

/** Cloudflare Workers AI on the tenant's own account: {accountId} + API token; {result:{response}}. */
function cloudflareAi(accountId: string, apiToken: string, model: string) {
  return async (req: ChatRequest, signal: AbortSignal): Promise<CallResult> => {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId.trim())}/ai/run/${model}`, {
      method: 'POST',
      signal,
      headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: req.messages, max_tokens: req.maxTokens ?? 700, temperature: req.temperature ?? 0.2 }),
    });
    if (!res.ok) throw await httpError(res);
    const j = (await res.json()) as { result?: { response?: unknown }; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    const r = j.result?.response;
    return { text: typeof r === 'string' ? r : JSON.stringify(r ?? ''), inputTokens: j.usage?.prompt_tokens, outputTokens: j.usage?.completion_tokens };
  };
}

// ------------------------------------------------------------------------------- provider lists
export function piiAllowed(env: Env): Set<string> {
  return new Set((env.AI_PII_PROVIDERS ?? 'workers-ai,groq').split(',').map((s) => s.trim()).filter(Boolean));
}

export function platformProviders(env: Env): Provider[] {
  const allow = piiAllowed(env);
  const workersModel = env.AI_MODEL_WORKERS ?? '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
  const groqModel = env.AI_MODEL_GROQ ?? 'llama-3.3-70b-versatile';
  const geminiModel = env.AI_MODEL_GEMINI ?? 'gemini-2.5-flash';
  return [
    {
      name: 'workers-ai',
      kind: 'workers-ai',
      model: workersModel,
      available: !!env.AI,
      allowPii: allow.has('workers-ai'),
      tenantOwned: false,
      async call(req) {
        const out = (await env.AI!.run(workersModel as keyof AiModels, {
          messages: req.messages,
          max_tokens: req.maxTokens ?? 700,
          temperature: req.temperature ?? 0.2,
          ...(req.json ? { response_format: { type: 'json_object' } } : {}),
        } as never)) as { response?: unknown; usage?: { prompt_tokens?: number; completion_tokens?: number } };
        const text = typeof out.response === 'string' ? out.response : JSON.stringify(out.response ?? '');
        return { text, inputTokens: out.usage?.prompt_tokens, outputTokens: out.usage?.completion_tokens };
      },
    },
    {
      name: 'groq',
      kind: 'groq',
      model: groqModel,
      available: !!env.GROQ_API_KEY,
      allowPii: allow.has('groq'),
      tenantOwned: false,
      call: (req, signal) => openAiCompatible('https://api.groq.com/openai/v1', env.GROQ_API_KEY!, groqModel)(req, signal),
    },
    {
      name: 'gemini',
      kind: 'gemini',
      model: geminiModel,
      available: !!env.GEMINI_API_KEY,
      allowPii: allow.has('gemini'),
      tenantOwned: false,
      call: (req, signal) => gemini(env.GEMINI_API_KEY!, geminiModel)(req, signal),
    },
  ];
}

export function tenantProvider(cfg: TenantProviderConfig): Provider {
  const d = TENANT_PROVIDER_DEFAULTS[cfg.provider];
  let call: Provider['call'];
  switch (cfg.provider) {
    case 'anthropic':
      call = anthropic(cfg.apiKey, cfg.model);
      break;
    case 'gemini':
      call = gemini(cfg.apiKey, cfg.model);
      break;
    case 'openrouter':
      call = openAiCompatible(d.baseUrl!, cfg.apiKey, cfg.model, { 'x-title': 'SanchalanOS' });
      break;
    case 'ollama':
      call = openAiCompatible(cfg.baseUrl ?? d.baseUrl ?? 'http://localhost:11434/v1', cfg.apiKey || 'ollama', cfg.model);
      break;
    case 'azure':
      call = azureOpenAi(cfg.baseUrl ?? '', cfg.apiKey, cfg.model);
      break;
    case 'cloudflare':
      call = cloudflareAi(cfg.baseUrl ?? '', cfg.apiKey, cfg.model);
      break;
    case 'huggingface':
      call = openAiCompatible(cfg.baseUrl ?? d.baseUrl ?? 'https://router.huggingface.co/v1', cfg.apiKey, cfg.model);
      break;
    default:
      call = openAiCompatible(cfg.baseUrl ?? d.baseUrl ?? '', cfg.apiKey, cfg.model);
  }
  return { name: `tenant:${cfg.id}`, kind: cfg.provider, model: cfg.model, available: true, allowPii: cfg.allowPii, tenantOwned: true, local: cfg.local ?? cfg.provider === 'ollama', call };
}

export function userProvider(cfg: TenantProviderConfig): Provider {
  const d = TENANT_PROVIDER_DEFAULTS[cfg.provider];
  let call: Provider['call'];
  switch (cfg.provider) {
    case 'anthropic': call = anthropic(cfg.apiKey, cfg.model); break;
    case 'gemini': call = gemini(cfg.apiKey, cfg.model); break;
    case 'openrouter': call = openAiCompatible(d.baseUrl!, cfg.apiKey, cfg.model, { 'x-title': 'SanchalanOS' }); break;
    case 'ollama': call = openAiCompatible(cfg.baseUrl ?? d.baseUrl ?? 'http://localhost:11434/v1', cfg.apiKey || 'ollama', cfg.model); break;
    case 'azure': call = azureOpenAi(cfg.baseUrl ?? '', cfg.apiKey, cfg.model); break;
    case 'cloudflare': call = cloudflareAi(cfg.baseUrl ?? '', cfg.apiKey, cfg.model); break;
    case 'huggingface': call = openAiCompatible(cfg.baseUrl ?? d.baseUrl ?? 'https://router.huggingface.co/v1', cfg.apiKey, cfg.model); break;
    default: call = openAiCompatible(cfg.baseUrl ?? d.baseUrl ?? '', cfg.apiKey, cfg.model);
  }
  return { name: `user:${cfg.id}`, kind: cfg.provider, model: cfg.model, available: true, allowPii: cfg.allowPii, tenantOwned: false, local: cfg.local ?? cfg.provider === 'ollama', call };
}

export function availableProviders(env: Env, containsPii: boolean): string[] {
  return platformProviders(env)
    .filter((p) => p.available && (!containsPii || p.allowPii))
    .map((p) => p.name);
}

export interface AttemptLog {
  provider: string;
  kind: string;
  model: string;
  ok: boolean;
  tenantOwned: boolean;
  latencyMs: number;
  inputTokens?: number;
  outputTokens?: number;
  error?: string;
}

/** Tries each eligible provider in order until one returns a usable answer. */
export async function chatWith(providerList: Provider[], req: ChatRequest, onAttempt?: (a: AttemptLog) => void): Promise<ChatResult> {
  const attempts: { provider: string; error: string }[] = [];
  for (const p of providerList) {
    if (!p.available) continue;
    if (req.containsPii && !p.allowPii) continue;
    if (req.images?.length && !VISION_KINDS.has(p.kind)) {
      attempts.push({ provider: p.tenantOwned ? `${p.kind} (your key)` : p.name, error: 'cannot read images' });
      continue;
    }
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), req.timeoutMs ?? TIMEOUT_MS);
    try {
      const r = await Promise.race([p.call(req, ctrl.signal), new Promise<never>((_, rej) => ctrl.signal.addEventListener('abort', () => rej(new Error('timeout'))))]);
      if (!r.text.trim()) throw new Error('empty response');
      if (req.json) {
        const parsed = extractJson(r.text); // throws on unparseable → fall through to next provider
        if (req.validate && !req.validate(parsed)) throw new Error('response failed validation'); // wrong shape → next provider
      }
      const result: ChatResult = { ...r, provider: p.tenantOwned ? `${p.kind} (your key)` : p.name, model: p.model, latencyMs: Date.now() - started };
      onAttempt?.({ provider: p.name, kind: p.kind, model: p.model, ok: true, tenantOwned: p.tenantOwned, latencyMs: result.latencyMs, inputTokens: r.inputTokens, outputTokens: r.outputTokens });
      return result;
    } catch (e) {
      const msg = (e as Error).message;
      attempts.push({ provider: p.tenantOwned ? `${p.kind} (your key)` : p.name, error: msg });
      onAttempt?.({ provider: p.name, kind: p.kind, model: p.model, ok: false, tenantOwned: p.tenantOwned, latencyMs: Date.now() - started, error: msg });
    } finally {
      clearTimeout(timer);
    }
  }
  throw new AiUnavailableError(attempts);
}

/** Platform-only routing (kept for callers without tenant context). */
export function chat(env: Env, req: ChatRequest, onAttempt?: (a: AttemptLog) => void): Promise<ChatResult> {
  return chatWith(platformProviders(env), req, onAttempt);
}

/** Tolerant JSON extraction (models sometimes wrap JSON in prose or code fences). */
/** The first complete, balanced JSON value ({…} or […]) in `t`, ignoring braces inside strings. */
function firstJsonValue(t: string): string | null {
  const open = t.search(/[{[]/);
  if (open < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < t.length; i++) {
    const c = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) return t.slice(open, i + 1);
    }
  }
  return null;
}

export function extractJson<T = unknown>(text: string): T {
  const t = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  // clean JSON first
  try {
    return JSON.parse(t) as T;
  } catch {
    /* fall through */
  }
  // the first complete balanced value — handles trailing prose, a second object, or extra tokens
  // after the JSON (e.g. "Unexpected non-whitespace character after JSON")
  const v = firstJsonValue(t);
  if (v) {
    try {
      return JSON.parse(v) as T;
    } catch {
      /* fall through */
    }
  }
  // last resort: the widest { … } slice (prose on both sides of a single object)
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(t.slice(start, end + 1)) as T;
    } catch {
      /* fall through */
    }
  }
  throw new Error('response was not JSON');
}

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  if (!env.AI) throw new AiUnavailableError([{ provider: 'workers-ai', error: 'AI binding not configured' }]);
  const model = env.AI_EMBEDDING_MODEL ?? '@cf/baai/bge-m3';
  const out = (await env.AI.run(model as keyof AiModels, { text: texts } as never)) as unknown as { data: number[][] };
  return out.data;
}
