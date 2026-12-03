/**
 * Google Drive Picker — lets the user choose a file that already lives in their Drive to transcribe.
 *
 * The limited `drive.file` scope can't read a file the app didn't create, so a pasted link to a
 * manually-uploaded recording fails. The Picker is Google's answer: choosing a file in Google's own
 * dialog grants the app per-file access under that same safe scope (no Google verification needed).
 * We then download the picked file in the browser with the short-lived token the Picker gives us, and
 * transcribe it the usual way. Nothing broad is ever requested, and the file stays in Drive.
 */
import { get } from './api';

type PickerConfig = { enabled: boolean; clientId: string | null; apiKey: string | null; appId: string | null };
export interface PickedFile { id: string; name: string; mimeType: string; sizeBytes: number; token: string }

let cfg: PickerConfig | null = null;
async function config(): Promise<PickerConfig> {
  if (!cfg) cfg = await get<PickerConfig>('/api/v1/drive-picker/config');
  return cfg;
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(s);
  });
}

let pickerReady = false;
async function ensurePicker(): Promise<void> {
  await loadScript('https://apis.google.com/js/api.js');
  if (pickerReady) return;
  await new Promise<void>((resolve) => (window as unknown as { gapi: any }).gapi.load('picker', { callback: () => resolve() }));
  pickerReady = true;
}

/** A fresh OAuth token for the drive.file scope, via Google Identity Services (a small consent popup). */
async function getToken(clientId: string): Promise<string> {
  await loadScript('https://accounts.google.com/gsi/client');
  const g = (window as unknown as { google: any }).google;
  return new Promise<string>((resolve, reject) => {
    const client = g.accounts.oauth2.initTokenClient({
      client_id: clientId,
      scope: 'https://www.googleapis.com/auth/drive.file',
      callback: (resp: { access_token?: string; error?: string }) => (resp?.access_token ? resolve(resp.access_token) : reject(new Error(resp?.error ?? 'Could not get Google access'))),
      error_callback: (err: { message?: string }) => reject(new Error(err?.message ?? 'Google sign-in was cancelled')),
    });
    client.requestAccessToken({ prompt: '' });
  });
}

/** Opens the Drive Picker. Resolves with the chosen file (+ a download token), or null if cancelled. */
export async function pickDriveFile(mimeTypes = 'audio/mpeg,audio/mp4,audio/wav,audio/ogg,audio/flac,audio/x-m4a,video/mp4,video/webm,video/quicktime'): Promise<PickedFile | null> {
  const c = await config();
  if (!c.enabled || !c.clientId || !c.apiKey) throw new Error('Google Drive Picker is not set up yet — ask your admin to add a Picker API key in the server settings.');
  await ensurePicker();
  const token = await getToken(c.clientId);
  const g = (window as unknown as { google: any }).google;
  return new Promise<PickedFile | null>((resolve) => {
    const view = new g.picker.DocsView(g.picker.ViewId.DOCS).setIncludeFolders(false).setSelectFolderEnabled(false).setMimeTypes(mimeTypes);
    const builder = new g.picker.PickerBuilder()
      .setOAuthToken(token)
      .setDeveloperKey(c.apiKey)
      .addView(view)
      .setCallback((data: { action: string; docs?: { id: string; name: string; mimeType: string; sizeBytes?: string | number }[] }) => {
        if (data.action === g.picker.Action.PICKED) {
          const d = data.docs?.[0];
          resolve(d ? { id: d.id, name: d.name, mimeType: d.mimeType, sizeBytes: Number(d.sizeBytes ?? 0), token } : null);
        } else if (data.action === g.picker.Action.CANCEL) {
          resolve(null);
        }
      });
    if (c.appId) builder.setAppId(c.appId);
    builder.build().setVisible(true);
  });
}

/** Downloads a picked Drive file's bytes in the browser, using the per-file token the Picker returned. */
export async function downloadPicked(file: PickedFile): Promise<Blob> {
  const res = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${file.token}` } });
  if (!res.ok) throw new Error(`Could not download the recording from Google Drive (${res.status})`);
  return res.blob();
}
