/**
 * Local AI endpoints the person already runs on their own machine (Ollama, a Whisper server,
 * Tesseract/OCR, image/video generators…). Because the browser — not the cloud Worker — is what can
 * reach http://localhost, this registry lives per-device in localStorage, with an explicit "allowed"
 * flag the person grants once and can revoke in Settings. Client features pick the right local tool
 * by capability. Local servers must allow this app's origin (CORS) for the browser to call them.
 */
export type LocalKind = 'llm' | 'stt' | 'tts' | 'ocr' | 'vision' | 'image' | 'video' | 'embeddings';
export type LocalStyle = 'openai' | 'ollama' | 'custom';
export type LocalEndpoint = { id: string; name: string; url: string; style: LocalStyle; kinds: LocalKind[]; model?: string; allowed: boolean };

export const LOCAL_KINDS: { key: LocalKind; label: string }[] = [
  { key: 'llm', label: 'Text / chat (LLM)' },
  { key: 'stt', label: 'Speech-to-text' },
  { key: 'tts', label: 'Text-to-speech' },
  { key: 'ocr', label: 'OCR (text from images)' },
  { key: 'vision', label: 'Vision / image understanding' },
  { key: 'image', label: 'Image generation' },
  { key: 'video', label: 'Video generation' },
  { key: 'embeddings', label: 'Embeddings' },
];

const KEY = 'local-ai-endpoints';

export function loadLocalEndpoints(): LocalEndpoint[] {
  try {
    const raw = localStorage.getItem(KEY);
    const list = raw ? (JSON.parse(raw) as LocalEndpoint[]) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function saveLocalEndpoints(list: LocalEndpoint[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* storage may be unavailable */
  }
}

/** The first allowed local endpoint that offers a capability (optionally of a given API style). */
export function localFor(kind: LocalKind, style?: LocalStyle): LocalEndpoint | null {
  return loadLocalEndpoints().find((e) => e.allowed && e.kinds.includes(kind) && (!style || e.style === style)) ?? null;
}

/** Reachable + CORS-permitted check. A 401/404 still means we reached it (so it's usable with a key/path). */
export async function pingLocal(url: string, style: LocalStyle): Promise<boolean> {
  const base = url.replace(/\/+$/, '');
  const probes = style === 'ollama' ? ['/api/tags', '/'] : ['/v1/models', '/health', '/'];
  for (const path of probes) {
    try {
      const r = await fetch(base + path, { method: 'GET' });
      if (r.ok || r.status === 401 || r.status === 404) return true;
    } catch {
      /* try the next probe */
    }
  }
  return false;
}

const trimBase = (u: string) => u.replace(/\/+$/, '');
export function fileToDataUrl(file: Blob): Promise<string> {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(new Error('read failed'));
    r.readAsDataURL(file);
  });
}

/** Chat / text generation against a local LLM (OpenAI-compatible or Ollama). */
export async function localChat(ep: LocalEndpoint, messages: { role: string; content: string }[]): Promise<string> {
  const base = trimBase(ep.url);
  if (ep.style === 'ollama') {
    const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ep.model || 'llama3.1', messages, stream: false }) });
    const j = (await r.json()) as { message?: { content?: string }; error?: string };
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j.message?.content || '';
  }
  const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ep.model || 'local', messages }) });
  const j = (await r.json()) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
  if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`);
  return j.choices?.[0]?.message?.content || '';
}

/** OCR or vision: send an image to a local vision/OCR model and get text back. */
export async function localVisionText(ep: LocalEndpoint, image: Blob, prompt: string): Promise<string> {
  const base = trimBase(ep.url);
  const dataUrl = await fileToDataUrl(image);
  if (ep.style === 'ollama') {
    const b64 = dataUrl.split(',')[1] ?? '';
    const r = await fetch(`${base}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ep.model || 'llava', messages: [{ role: 'user', content: prompt, images: [b64] }], stream: false }) });
    const j = (await r.json()) as { message?: { content?: string }; error?: string };
    if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
    return j.message?.content || '';
  }
  if (ep.style === 'custom') {
    const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ image: dataUrl, prompt }) });
    const j = (await r.json().catch(() => ({}))) as { text?: string; result?: string };
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return j.text || j.result || '';
  }
  const r = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ep.model || 'llava', messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: dataUrl } }] }] }) });
  const j = (await r.json()) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
  if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`);
  return j.choices?.[0]?.message?.content || '';
}

/** Image generation against a local endpoint. Returns a data/blob URL to display. */
export async function localImage(ep: LocalEndpoint, prompt: string): Promise<string> {
  const base = trimBase(ep.url);
  if (ep.style === 'custom') {
    // Automatic1111-style txt2img, else a {prompt}->{url|image} endpoint
    const r = await fetch(`${base}/sdapi/v1/txt2img`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt, steps: 20 }) }).catch(() => null);
    if (r && r.ok) { const j = (await r.json()) as { images?: string[] }; if (j.images?.[0]) return `data:image/png;base64,${j.images[0]}`; }
    const r2 = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
    const j2 = (await r2.json().catch(() => ({}))) as { url?: string; image?: string; b64_json?: string };
    if (!r2.ok) throw new Error(`HTTP ${r2.status}`);
    if (j2.url) return j2.url;
    if (j2.b64_json) return `data:image/png;base64,${j2.b64_json}`;
    if (j2.image) return j2.image.startsWith('data:') ? j2.image : `data:image/png;base64,${j2.image}`;
    throw new Error('No image in the response');
  }
  const r = await fetch(`${base}/v1/images/generations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: ep.model || 'local', prompt, response_format: 'b64_json' }) });
  const j = (await r.json()) as { data?: { b64_json?: string; url?: string }[]; error?: { message?: string } };
  if (!r.ok) throw new Error(j.error?.message || `HTTP ${r.status}`);
  const d = j.data?.[0];
  if (d?.b64_json) return `data:image/png;base64,${d.b64_json}`;
  if (d?.url) return d.url;
  throw new Error('No image in the response');
}

/** Video generation against a local endpoint (a {prompt} -> {url|video} service). */
export async function localVideo(ep: LocalEndpoint, prompt: string): Promise<string> {
  const base = trimBase(ep.url);
  const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt }) });
  const j = (await r.json().catch(() => ({}))) as { url?: string; video?: string; b64_json?: string };
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  if (j.url) return j.url;
  if (j.video) return j.video.startsWith('http') || j.video.startsWith('data:') ? j.video : `data:video/mp4;base64,${j.video}`;
  if (j.b64_json) return `data:video/mp4;base64,${j.b64_json}`;
  throw new Error('No video URL in the response');
}
