/**
 * Lightweight, in-memory tracer for the Parth voice pipeline, so "it isn't listening" can be
 * diagnosed from real events. Kept per-tab (a ring buffer), mirrored to console.debug, and exposed
 * on window.__parth for quick inspection/export. No secrets are recorded (config/local endpoints
 * hold URLs and flags only). Turn off with localStorage['parth-debug']='0'.
 */
export type ParthEvent = { t: number; ev: string; data?: Record<string, unknown> };
const BUF: ParthEvent[] = [];
const MAX = 800;
let enabled = true;
try { enabled = localStorage.getItem('parth-debug') !== '0'; } catch { /* storage off */ }

export function setParthDebug(on: boolean) {
  enabled = on;
  try { localStorage.setItem('parth-debug', on ? '1' : '0'); } catch { /* */ }
}
export function parthLog(ev: string, data?: Record<string, unknown>) {
  if (!enabled) return;
  BUF.push({ t: Date.now(), ev, data });
  if (BUF.length > MAX) BUF.shift();
  try { console.debug('[Parth]', ev, data ?? ''); } catch { /* */ }
}
export function parthLogs(): ParthEvent[] { return BUF.slice(); }
export function parthLogText(): string {
  return BUF.map((e) => `${new Date(e.t).toISOString().slice(11, 23)} ${e.ev}${e.data ? ' ' + JSON.stringify(e.data) : ''}`).join('\n');
}
export function clearParthLogs() { BUF.length = 0; }

/** A snapshot of the environment that decides whether voice can work at all. */
export async function parthEnv(): Promise<Record<string, unknown>> {
  const w = (typeof window !== 'undefined' ? window : {}) as Record<string, unknown>;
  let mic = 'unknown';
  try {
    const st = await (navigator.permissions as { query?: (d: { name: PermissionName }) => Promise<PermissionStatus> } | undefined)?.query?.({ name: 'microphone' as PermissionName });
    mic = st?.state ?? 'unknown';
  } catch { /* unsupported */ }
  const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
  const json = (k: string) => { try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch { return null; } };
  return {
    speechRecognition: !!(w.SpeechRecognition || w.webkitSpeechRecognition),
    speechSynthesis: !!w.speechSynthesis,
    getUserMedia: !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia),
    micPermission: mic,
    secureContext: typeof isSecureContext !== 'undefined' ? isSecureContext : undefined,
    online: navigator.onLine,
    language: navigator.language,
    speakAloud: read('asst-speak'),
    config: json('asst-config'),
    localEndpoints: json('local-ai-endpoints'),
    ua: navigator.userAgent,
  };
}
export async function parthDiagnostics(): Promise<string> {
  return `== Parth diagnostics ==\n${JSON.stringify(await parthEnv(), null, 2)}\n\n== events (newest last) ==\n${parthLogText()}`;
}
try {
  (window as unknown as Record<string, unknown>).__parth = { logs: parthLogs, text: parthLogText, env: parthEnv, diagnostics: parthDiagnostics, clear: clearParthLogs, debug: setParthDebug };
} catch { /* */ }
