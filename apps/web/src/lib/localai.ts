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
