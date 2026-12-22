/**
 * API client. The access token lives only in memory; the refresh token is an HttpOnly cookie.
 * On 401 the client refreshes once (single-flight) and retries.
 * On hosts without a workspace mapping (localhost / workers.dev) the workspace slug is sent as
 * X-Tenant; the API only honours that header outside production.
 */
import { progress } from './progress';

let accessToken: string | null = null;
let refreshing: Promise<boolean> | null = null;
let refreshTimer: ReturnType<typeof setTimeout> | null = null;

/** Refresh the access token a minute before it expires, so long-open pages (and fast pollers) never
 *  hit an expired token and log a 401 before the reactive refresh kicks in. */
export function scheduleRefresh(expiresInSec: number) {
  if (refreshTimer) clearTimeout(refreshTimer);
  const ms = Math.max(expiresInSec - 60, 30) * 1000;
  refreshTimer = setTimeout(() => { void refreshSession(); }, ms);
}
const WS_KEY = 'synapse.workspace';

export function getWorkspace(): string | null {
  try {
    return localStorage.getItem(WS_KEY);
  } catch {
    return null;
  }
}
export function setWorkspace(slug: string | null) {
  try {
    if (slug) localStorage.setItem(WS_KEY, slug);
    else localStorage.removeItem(WS_KEY);
  } catch {
    /* storage unavailable */
  }
}
export function setAccessToken(t: string | null) {
  accessToken = t;
  if (!t && refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
}
export function getAccessToken(): string | null {
  return accessToken;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: { field?: string; message: string; path?: string }[],
  ) {
    super(message);
  }
}

let onSessionExpired: (() => void) | null = null;
export function onExpired(fn: () => void) {
  onSessionExpired = fn;
}
let onMfaSetupRequired: (() => void) | null = null;
/** called when the workspace starts requiring two-factor while someone is signed in */
export function onMfaRequired(fn: () => void) {
  onMfaSetupRequired = fn;
}

function headers(extra?: HeadersInit): Headers {
  const h = new Headers(extra);
  h.set('x-requested-with', 'synapse');
  const ws = getWorkspace();
  if (ws) h.set('x-tenant', ws);
  if (accessToken) h.set('authorization', `Bearer ${accessToken}`);
  return h;
}

export async function refreshSession(): Promise<boolean> {
  refreshing ??= (async () => {
    try {
      const res = await fetch('/api/auth/refresh', { method: 'POST', headers: headers(), credentials: 'same-origin' });
      if (!res.ok) return false;
      const j = (await res.json()) as { accessToken: string; expiresIn?: number };
      accessToken = j.accessToken;
      if (typeof j.expiresIn === 'number') scheduleRefresh(j.expiresIn);
      return true;
    } catch {
      return false;
    } finally {
      setTimeout(() => (refreshing = null), 0);
    }
  })();
  return refreshing;
}

export async function api<T = unknown>(path: string, init: { method?: string; body?: unknown; headers?: HeadersInit } = {}, retry = true): Promise<T> {
  progress.reqStart();
  try {
  const h = headers(init.headers);
  if (init.body !== undefined) h.set('content-type', 'application/json');
  const res = await fetch(path, { method: init.method ?? 'GET', headers: h, body: init.body === undefined ? undefined : JSON.stringify(init.body), credentials: 'same-origin' });
  if (res.status === 401 && retry && !path.startsWith('/api/auth/')) {
    if (await refreshSession()) return api<T>(path, init, false);
    onSessionExpired?.();
  }
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const e = json?.error ?? {};
    if (res.status === 403 && e.code === 'mfa_setup_required') onMfaSetupRequired?.();
    throw new ApiError(res.status, e.code ?? 'error', e.message ?? `Request failed (${res.status})`, e.details);
  }
  return json as T;
  } finally {
    progress.reqEnd();
  }
}

export const get = <T,>(p: string) => api<T>(p);
export const post = <T,>(p: string, body?: unknown) => api<T>(p, { method: 'POST', body: body ?? {} });
export const patch = <T,>(p: string, body: unknown, headers?: HeadersInit) => api<T>(p, { method: 'PATCH', body, headers });
export const put = <T,>(p: string, body: unknown) => api<T>(p, { method: 'PUT', body });
export const del = <T,>(p: string) => api<T>(p, { method: 'DELETE' });

/** Authenticated file download (e.g. CSV export). Returns response headers for row counts. */
export async function download(path: string, fallbackName: string, retry = true): Promise<Headers> {
  // a labeled task so exports / generated PDFs / reports show real progress in the global bar
  const task = progress.task(`Preparing ${fallbackName || 'download'}…`);
  try {
    const res = await fetch(path, { headers: headers(), credentials: 'same-origin' });
    if (res.status === 401 && retry && (await refreshSession())) return download(path, fallbackName, false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new ApiError(res.status, j?.error?.code ?? 'error', j?.error?.message ?? `Download failed (${res.status})`);
    }
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName;
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return res.headers;
  } finally {
    task.end();
  }
}

/** An authenticated text download kept in memory (e.g. a CSV to turn into a PDF report). */
export async function getText(path: string, retry = true): Promise<{ text: string; headers: Headers }> {
  progress.reqStart();
  try {
    const res = await fetch(path, { headers: headers(), credentials: 'same-origin' });
    if (res.status === 401 && retry && (await refreshSession())) return getText(path, false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new ApiError(res.status, j?.error?.code ?? 'error', j?.error?.message ?? `Download failed (${res.status})`);
    }
    return { text: await res.text(), headers: res.headers };
  } finally {
    progress.reqEnd();
  }
}

/** Authenticated binary download kept in memory (e.g. a recording streamed from a Drive link). */
export async function getBlob(path: string, retry = true): Promise<Blob> {
  progress.reqStart();
  try {
    const res = await fetch(path, { headers: headers(), credentials: 'same-origin' });
    if (res.status === 401 && retry && (await refreshSession())) return getBlob(path, false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new ApiError(res.status, j?.error?.code ?? 'error', j?.error?.message ?? `Download failed (${res.status})`);
    }
    return res.blob();
  } finally {
    progress.reqEnd();
  }
}

/** Raw binary upload (files): the body is sent as-is, metadata goes in the query string. */
export async function upload<T = unknown>(path: string, file: Blob, retry = true): Promise<T> {
  progress.reqStart();
  try {
    const h = headers({ 'content-type': 'application/octet-stream' });
    const res = await fetch(path, { method: 'POST', headers: h, body: file, credentials: 'same-origin' });
    if (res.status === 401 && retry && (await refreshSession())) return upload<T>(path, file, false);
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const e = json?.error ?? {};
      throw new ApiError(res.status, e.code ?? 'error', e.message ?? `Upload failed (${res.status})`, e.details);
    }
    return json as T;
  } finally {
    progress.reqEnd();
  }
}

/** Authenticated POST returning binary (e.g. synthesized speech audio). */
export async function postBlob(path: string, body?: unknown, retry = true, timeoutMs = 12000): Promise<Blob> {
  progress.reqStart();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const h = headers({ 'content-type': 'application/json' });
    const res = await fetch(path, { method: 'POST', headers: h, body: JSON.stringify(body ?? {}), credentials: 'same-origin', signal: ctrl.signal });
    if (res.status === 401 && retry && (await refreshSession())) return postBlob(path, body, false, timeoutMs);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new ApiError(res.status, j?.error?.code ?? 'error', j?.error?.message ?? `Request failed (${res.status})`);
    }
    return res.blob();
  } finally {
    clearTimeout(timer);
    progress.reqEnd();
  }
}

/** Authenticated POST of raw audio (its own content-type), returning JSON (e.g. transcription). */
export async function postAudio<T = unknown>(path: string, file: Blob, retry = true): Promise<T> {
  progress.reqStart();
  try {
    const h = headers({ 'content-type': file.type || 'audio/webm' });
    const res = await fetch(path, { method: 'POST', headers: h, body: file, credentials: 'same-origin' });
    if (res.status === 401 && retry && (await refreshSession())) return postAudio<T>(path, file, false);
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) {
      const e = json?.error ?? {};
      throw new ApiError(res.status, e.code ?? 'error', e.message ?? `Transcription failed (${res.status})`, e.details);
    }
    return json as T;
  } finally {
    progress.reqEnd();
  }
}
