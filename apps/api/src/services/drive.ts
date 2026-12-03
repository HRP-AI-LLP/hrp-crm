/**
 * Google Drive for large files that don't fit the 25 MB `files` / R2 limit — call recordings and big
 * client documents. The workspace's connected Google account (My account → Mailboxes, Drive granted)
 * owns the files, so they stay private. The browser uploads straight to Drive through a resumable
 * session the server opens, and the server reads a file back only when it needs to (to summarise a
 * document, say). Nothing large ever passes through the Worker's request/memory limits.
 */
import type { Env } from '../env';
import type { Tx } from '../lib/db';
import { badRequest } from '../lib/errors';

/** The file id inside a Google Drive link (…/file/d/<id>/…, open?id=<id>, uc?id=<id>). */
export function driveIdFromUrl(url: string): string | null {
  const m = url.match(/\/file\/d\/([A-Za-z0-9_-]{10,})/) ?? url.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
  return m ? m[1]! : null;
}

/** A fresh access token for the workspace's connected Google account that has Drive access. */
export async function tenantDriveToken(env: Env, tx: Tx, tenantId: string): Promise<string> {
  const { mailboxToken } = await import('./integrations');
  const acc = await tx.one<Record<string, any>>(
    `select * from integrations where tenant_id = $1 and provider = 'google' and status = 'active' and coalesce((config ->> 'drive')::boolean, false) = true
       order by coalesce((config ->> 'primary')::boolean, false) desc, created_at limit 1`,
    [tenantId],
  );
  if (!acc) throw badRequest('Connect a Google account with Drive access first — My account → Mailboxes → reconnect to grant Drive — then try again.');
  return mailboxToken(env, tx, acc as never);
}

export interface DriveMeta {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  webViewLink?: string;
}

/** Metadata for a Drive file the connected account can see. */
export async function driveMeta(token: string, fileId: string): Promise<DriveMeta> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) {
    if (res.status === 404) throw badRequest('That file is not in the connected Google account. Share it with the connected account, or connect the account that owns it.');
    if (res.status === 403) throw badRequest('The connected Google account cannot open that file. Share the file with it, or reconnect it to grant Drive access.');
    if (res.status === 401) throw badRequest('The Google account needs reconnecting (its access expired).');
    throw new Error(`Google Drive: ${json?.error?.message ?? res.statusText}`);
  }
  return json as DriveMeta;
}

/** Streams a Drive file's bytes — the caller returns this straight to the browser (no buffering). */
export async function driveDownload(token: string, fileId: string): Promise<Response> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media&supportsAllDrives=true`, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok || !res.body) {
    if (res.status === 403 || res.status === 404) throw badRequest('The connected Google account cannot open that file. Share the file with it, or connect the account that owns it.');
    throw new Error(`Google Drive: could not download the file (${res.status})`);
  }
  return res;
}

/** The bytes of a Drive file, buffered — only for files small enough to process in the Worker. */
export async function driveBytes(token: string, fileId: string): Promise<Uint8Array> {
  const res = await driveDownload(token, fileId);
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Opens a resumable upload session on the connected Drive and returns the session URL the browser PUTs
 * the file to. `origin` is the browser's origin — Google records it on the session so the browser can
 * read the completion response under CORS (a session opened without it is not browser-readable).
 */
export async function driveResumableStart(token: string, meta: { name: string; mimeType: string; size: number; origin?: string | null; parents?: string[] }): Promise<string> {
  const res = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,mimeType,size,webViewLink', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-type': meta.mimeType || 'application/octet-stream',
      'x-upload-content-length': String(Math.max(1, Math.floor(meta.size))),
      ...(meta.origin ? { origin: meta.origin } : {}),
    },
    body: JSON.stringify({ name: meta.name, ...(meta.parents ? { parents: meta.parents } : {}) }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    if (res.status === 403 && /insufficient|scope/i.test(t)) throw badRequest('This Google account cannot use Drive yet — reconnect it to grant Drive access.');
    if (res.status === 401) throw badRequest('The Google account needs reconnecting (its access expired).');
    throw new Error(`Google Drive: could not start the upload (${res.status})`);
  }
  const url = res.headers.get('location');
  if (!url) throw new Error('Google Drive did not return an upload URL');
  return url;
}
