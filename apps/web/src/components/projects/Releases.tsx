/**
 * Releases: the kind (major, minor, patch, hotfix, pre-release, maintenance), the version read from
 * the code and bumped by the kind, the milestone it delivers and the sprints that feed it, release
 * notes — and how it reaches people: a web deployment, a Windows / macOS installer by mail, Google
 * Drive, OneDrive or SharePoint, Google Play, TestFlight and the App Store, each with its checklist.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { del, get, patch, post, put, upload } from '../../lib/api';
import { date } from '../../lib/format';
import { Empty, Kpi, Modal, Spinner, useToast } from '../ui';

type Json = Record<string, any>;

export const RELEASE_TYPES: [string, string, string][] = [
  ['major', 'Major', 'Big changes; may break what users or other systems rely on (1.4.2 → 2.0.0)'],
  ['minor', 'Minor', 'New features, nothing breaks (1.4.2 → 1.5.0)'],
  ['patch', 'Patch', 'Fixes and small improvements (1.4.2 → 1.4.3)'],
  ['hotfix', 'Hotfix', 'An urgent fix for what is live, out of the usual plan (1.4.2 → 1.4.3)'],
  ['prerelease', 'Pre-release (beta / RC)', 'For testers before the real release (1.5.0-beta.1)'],
  ['maintenance', 'Maintenance', 'Updates of libraries, security, performance — no new features'],
];
const TYPE_CHIP: Record<string, string> = { major: 'bad', minor: 'info', patch: '', hotfix: 'warn', prerelease: '', maintenance: '' };

export const PLATFORM: Record<string, string> = { web: 'Web', windows: 'Windows', macos: 'macOS', linux: 'Linux', android: 'Android', ios: 'iPhone / iPad', api: 'API / backend', other: 'Other' };
export const METHOD: Record<string, string> = {
  deploy: 'Deploy to a server',
  email: 'Send by email',
  google_drive: 'Share on Google Drive',
  onedrive: 'Share on OneDrive',
  sharepoint: 'Share on SharePoint',
  download_link: 'Download link',
  play_store: 'Google Play',
  app_store: 'App Store',
  testflight: 'TestFlight (iOS testers)',
  microsoft_store: 'Microsoft Store',
  other: 'Other',
};
const METHODS_FOR: Record<string, string[]> = {
  web: ['deploy', 'other'],
  api: ['deploy', 'other'],
  windows: ['email', 'onedrive', 'google_drive', 'sharepoint', 'download_link', 'microsoft_store', 'other'],
  macos: ['email', 'google_drive', 'onedrive', 'sharepoint', 'download_link', 'app_store', 'other'],
  linux: ['download_link', 'email', 'google_drive', 'onedrive', 'sharepoint', 'other'],
  android: ['play_store', 'download_link', 'email', 'google_drive', 'other'],
  ios: ['testflight', 'app_store', 'other'],
  other: Object.keys(METHOD),
};
const TARGET_LABEL: Record<string, [string, string]> = {
  deploy: ['Environment', 'e.g. Production — Cloudflare'],
  play_store: ['Track', 'Internal / Closed / Open testing / Production'],
  app_store: ['Release', 'e.g. Manual release after approval'],
  testflight: ['Testers', 'e.g. Internal + client group'],
  email: ['Sent to (group)', 'e.g. FCI Noida accounts team'],
  google_drive: ['Folder', 'e.g. Shared drive / Releases'],
  onedrive: ['Folder', 'e.g. Releases/CPF'],
  sharepoint: ['Site / library', 'e.g. FCI-Projects / Releases'],
  download_link: ['Who may download', 'e.g. Anyone with the link'],
  microsoft_store: ['Flight', 'e.g. Public'],
  other: ['Where', ''],
};
const URL_LABEL: Record<string, string> = { deploy: 'Site URL', play_store: 'Play listing / console link', app_store: 'App Store link', testflight: 'TestFlight link', email: 'Download link in the mail', download_link: 'Download link', microsoft_store: 'Store link' };
const BUILD_LABEL: Record<string, string> = { play_store: 'Version code', app_store: 'Build number', testflight: 'Build number', deploy: 'Commit / build', microsoft_store: 'Package version' };
const CH_STATUS: Record<string, [string, string]> = { planned: ['Planned', ''], in_progress: ['In progress', 'info'], in_review: ['In review', 'warn'], done: ['Done / live', 'good'], failed: ['Failed', 'bad'], rejected: ['Rejected', 'bad'] };
const ICON: Record<string, string> = { web: '🌐', windows: '🪟', macos: '🍎', linux: '🐧', android: '🤖', ios: '📱', api: '🔌', other: '📦' };

function useAct(keys: unknown[][]) {
  const qc = useQueryClient();
  const toast = useToast();
  return async <T,>(fn: () => Promise<T>, ok?: string): Promise<T | null> => {
    try {
      const r = await fn();
      if (ok) toast(ok);
      for (const k of keys) qc.invalidateQueries({ queryKey: k });
      return r;
    } catch (e) {
      toast((e as Error).message, true);
      return null;
    }
  };
}

const PLAY_STATE: Record<string, [string, string]> = { live: ['Live', 'good'], draft: ['Draft', ''], halted: ['Halted', 'bad'], in_review: ['In review', 'info'], none: ['—', ''] };

/** Links a mobile project to its Google Play / App Store app and shows each track's live status. */
function StorePanel({ id, manage }: { id: string; manage: boolean }) {
  const toast = useToast();
  const qc = useQueryClient();
  const store = useQuery({ queryKey: ['store', id], queryFn: () => get<Json>(`/api/v1/projects/${id}/store`) });
  const conns = useQuery({ queryKey: ['stores'], queryFn: () => get<{ items: Json[] }>('/api/v1/stores'), enabled: manage });
  const status = useQuery({ queryKey: ['store-status', id], queryFn: () => get<Json>(`/api/v1/projects/${id}/store/status`), enabled: !!store.data?.connectionId, retry: false });
  const [editing, setEditing] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [f, setF] = useState<{ connectionId: string; appId: string; track: string }>({ connectionId: '', appId: '', track: 'production' });
  if (!store.data) return null;
  const linked = !!store.data.connectionId;
  const begin = () => {
    setF({ connectionId: store.data!.connectionId ?? '', appId: store.data!.appId ?? '', track: store.data!.track ?? 'production' });
    setEditing(true);
  };
  const save = async () => {
    try {
      await put(`/api/v1/projects/${id}/store`, { connectionId: f.connectionId || null, appId: f.appId.trim() || null, track: f.track });
      setEditing(false);
      qc.invalidateQueries({ queryKey: ['store', id] });
      qc.invalidateQueries({ queryKey: ['store-status', id] });
      toast('Store link saved');
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <section className="card stack" style={{ padding: 14, gap: 10 }}>
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
        <b>App store</b>
        {manage && !editing && (
          <button className="btn sm ghost" onClick={begin}>
            {linked ? 'Change' : 'Link app'}
          </button>
        )}
      </div>
      {!linked && !editing && <p className="muted small" style={{ margin: 0 }}>Link this project to its Google Play (or App Store) app to track releases and review status here. Connect a store account first in Settings → App stores.</p>}
      {editing && (
        <div className="stack" style={{ gap: 8 }}>
          <div className="grid2">
            <label className="field">
              Store account
              <select value={f.connectionId} onChange={(e) => setF({ ...f, connectionId: e.target.value })}>
                <option value="">Not linked</option>
                {(conns.data?.items ?? []).map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.label} ({c.kind === 'google_play' ? 'Google Play' : 'App Store'})
                  </option>
                ))}
              </select>
              {manage && (
                <button type="button" className="btn ghost sm" style={{ marginTop: 4, alignSelf: 'flex-start' }} onClick={() => setConnecting(true)}>
                  + Connect Google Play
                </button>
              )}
            </label>
            <label className="field">
              Package / bundle id
              <input value={f.appId} placeholder="e.g. in.hrpai.ludoverse" onChange={(e) => setF({ ...f, appId: e.target.value })} />
            </label>
          </div>
          <label className="field" style={{ maxWidth: 240 }}>
            Default track
            <select value={f.track} onChange={(e) => setF({ ...f, track: e.target.value })}>
              {(store.data.tracks as string[]).map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </label>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn primary sm" onClick={save}>
              Save
            </button>
            <button className="btn ghost sm" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {linked && !editing && (
        <>
          <div className="muted small">
            {store.data.label} · <code>{store.data.appId}</code>
          </div>
          {status.isError ? (
            <small className="muted" style={{ color: 'var(--bad)' }}>{(status.error as Error).message}</small>
          ) : status.data ? (
            <table className="data">
              <thead>
                <tr>
                  <th>Track</th>
                  <th>Version</th>
                  <th>Build</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {(status.data.tracks as Json[]).map((t) => {
                  const [lbl, cls] = PLAY_STATE[String(t.status)] ?? [String(t.status), ''];
                  return (
                    <tr key={t.track}>
                      <td>{t.track}</td>
                      <td>{t.versionName ?? '—'}</td>
                      <td>{(t.versionCodes ?? []).join(', ') || '—'}</td>
                      <td>
                        <span className={`chip ${cls}`}>{lbl}{t.rolloutPercent != null && t.rolloutPercent < 100 ? ` ${t.rolloutPercent}%` : ''}</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : (
            <Spinner />
          )}
          <div>
            <button className="btn sm ghost" onClick={() => qc.invalidateQueries({ queryKey: ['store-status', id] })} disabled={status.isFetching}>
              {status.isFetching ? 'Checking…' : 'Check status'}
            </button>
          </div>
          {store.data.kind === 'google_play' && <VitalsPanel id={id} />}
          {store.data.kind === 'google_play' && <ReportsPanel id={id} manage={manage} connection={(conns.data?.items ?? []).find((c) => c.id === store.data!.connectionId) ?? null} />}
        </>
      )}
      {connecting && (
        <ConnectStore
          onClose={() => setConnecting(false)}
          onDone={(newId) => {
            setConnecting(false);
            qc.invalidateQueries({ queryKey: ['stores'] });
            setF((x) => ({ ...x, connectionId: newId }));
          }}
        />
      )}
    </section>
  );
}

/** A tiny inline sparkline for a value timeline. */
function Sparkline({ points, color = 'var(--brand-600)' }: { points: { date: string; value: number }[]; color?: string }) {
  if (points.length < 2) return null;
  const w = 120;
  const h = 28;
  const vals = points.map((p) => p.value);
  const min = Math.min(...vals);
  const max = Math.max(...vals);
  const span = max - min || 1;
  const d = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = h - ((p.value - min) / span) * (h - 4) - 2;
      return `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} style={{ display: 'block', marginTop: 4 }} aria-hidden="true">
      <path d={d} fill="none" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Android vitals (crash rate, ANR rate, active users) for the linked Play app. */
function VitalsPanel({ id }: { id: string }) {
  const v = useQuery({ queryKey: ['store-vitals', id], queryFn: () => get<Json>(`/api/v1/projects/${id}/store/vitals`), retry: false, staleTime: 600_000 });
  const pct = (x: number | null) => (x == null ? '—' : `${(x * 100).toFixed(x < 0.01 ? 3 : 2)}%`);
  const num = (x: number | null) => (x == null ? '—' : Math.round(x).toLocaleString('en-IN'));
  return (
    <div style={{ marginTop: 16 }}>
      <div className="spread" style={{ alignItems: 'baseline' }}>
        <b>App health (Android vitals)</b>
        <span className="muted small">Last {v.data?.days ?? 28} days · from Google Play</span>
      </div>
      {v.isLoading ? (
        <Spinner />
      ) : v.error ? (
        <p className="notice small" style={{ marginTop: 8 }}>
          {(v.error as Error).message}
        </p>
      ) : (
        <div className="kpis" style={{ margin: '8px 0 0' }}>
          <Kpi
            l="User-perceived crash rate"
            v={pct(v.data!.crashRate.latest)}
            tone={v.data!.crashRate.latest > 0.0109 ? 'bad' : v.data!.crashRate.latest != null ? 'good' : undefined}
            sub={<Sparkline points={v.data!.crashRate.series} color="var(--bad)" />}
          />
          <Kpi
            l="User-perceived ANR rate"
            v={pct(v.data!.anrRate.latest)}
            tone={v.data!.anrRate.latest > 0.0047 ? 'bad' : v.data!.anrRate.latest != null ? 'good' : undefined}
            sub={<Sparkline points={v.data!.anrRate.series} color="var(--warn, #d97706)" />}
          />
          {v.data!.slowRenderingRate?.latest != null && (
            <Kpi
              l="Slow rendering (20 fps)"
              v={pct(v.data!.slowRenderingRate.latest)}
              tone={v.data!.slowRenderingRate.latest > 0.25 ? 'bad' : 'good'}
              sub={<Sparkline points={v.data!.slowRenderingRate.series} color="var(--warn, #d97706)" />}
            />
          )}
          {v.data!.excessiveWakeupRate?.latest != null && (
            <Kpi
              l="Excessive wakeups"
              v={pct(v.data!.excessiveWakeupRate.latest)}
              tone={v.data!.excessiveWakeupRate.latest > 0.1 ? 'bad' : 'good'}
              sub={<Sparkline points={v.data!.excessiveWakeupRate.series} color="var(--warn, #d97706)" />}
            />
          )}
          <Kpi l="Active users / day" v={num(v.data!.activeUsers.latest)} sub={<Sparkline points={v.data!.activeUsers.series} />} />
        </div>
      )}
      <p className="muted small" style={{ marginTop: 6 }}>
        Google's “bad behaviour” thresholds: crash rate 1.09%, ANR rate 0.47%, slow rendering 25%, excessive wakeups 10%. Installs, ratings and revenue come next (they need the reports bucket).
      </p>
    </div>
  );
}

/** Installs, ratings and estimated revenue from the Play reports Cloud Storage bucket. */
function ReportsPanel({ id, manage, connection }: { id: string; manage: boolean; connection: Json | null }) {
  const qc = useQueryClient();
  const toast = useToast();
  const hasBucket = !!connection?.reportsBucket;
  const r = useQuery({ queryKey: ['store-reports', id], queryFn: () => get<Json>(`/api/v1/projects/${id}/store/reports`), retry: false, staleTime: 3_600_000, enabled: hasBucket });
  const [bucket, setBucket] = useState('');
  const num = (x: number | null) => (x == null ? '—' : Math.round(x).toLocaleString('en-IN'));
  const sum = (s: Json | undefined) => ((s?.series as Json[] | undefined) ?? []).reduce((t, p) => t + Number(p.value || 0), 0);
  const saveBucket = async () => {
    if (!connection) return;
    try {
      await patch(`/api/v1/stores/${connection.id}`, { reportsBucket: bucket.trim() });
      toast('Reports bucket saved');
      qc.invalidateQueries({ queryKey: ['stores'] });
      qc.invalidateQueries({ queryKey: ['store-reports', id] });
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  if (!hasBucket)
    return (
      <div style={{ marginTop: 16 }}>
        <b>Installs, ratings &amp; revenue</b>
        {manage && connection ? (
          <div className="stack" style={{ gap: 6, marginTop: 6 }}>
            <p className="muted small" style={{ margin: 0 }}>Add the Play reports bucket to show installs, ratings and revenue. Play Console → Download reports shows it (like pubsite_prod_1234567890); grant the service account “Storage Object Viewer” on it.</p>
            <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
              <input value={bucket} placeholder="pubsite_prod_1234567890" onChange={(e) => setBucket(e.target.value)} />
              <button className="btn sm primary" disabled={bucket.trim().length < 5} onClick={saveBucket}>Save bucket</button>
            </div>
          </div>
        ) : (
          <p className="muted small" style={{ marginTop: 6 }}>Set the reports bucket on the Google Play connection to show installs, ratings and revenue.</p>
        )}
      </div>
    );
  return (
    <div style={{ marginTop: 16 }}>
      <div className="spread" style={{ alignItems: 'baseline' }}>
        <b>Installs, ratings &amp; revenue</b>
        <span className="muted small">Last {(r.data?.months as string[] | undefined)?.length ?? 6} months · from the Play reports bucket</span>
      </div>
      {r.isLoading ? (
        <Spinner />
      ) : r.error ? (
        <p className="notice small" style={{ marginTop: 8 }}>{(r.error as Error).message}</p>
      ) : r.data ? (
        <>
          <div className="kpis" style={{ margin: '8px 0 0' }}>
            <Kpi l="Installs (period)" v={num(sum(r.data.installs))} sub={<Sparkline points={(r.data.installs?.series as { date: string; value: number }[]) ?? []} />} />
            <Kpi l="Uninstalls (period)" v={num(sum(r.data.uninstalls))} sub={<Sparkline points={(r.data.uninstalls?.series as { date: string; value: number }[]) ?? []} color="var(--bad)" />} />
            <Kpi l="Active devices" v={num(r.data.activeDevices?.latest ?? null)} sub={<Sparkline points={(r.data.activeDevices?.series as { date: string; value: number }[]) ?? []} />} />
            <Kpi l="Average rating" v={r.data.rating?.latest == null ? '—' : `${Number(r.data.rating.latest).toFixed(2)} / 5`} sub={<Sparkline points={(r.data.rating?.series as { date: string; value: number }[]) ?? []} color="var(--warn, #d97706)" />} />
          </div>
          {((r.data.revenue as Json[]) ?? []).length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div className="small muted" style={{ marginBottom: 4 }}>Estimated revenue (from the earnings reports)</div>
              <table className="data">
                <tbody>
                  {(r.data.revenue as Json[]).map((m) => (
                    <tr key={m.month}>
                      <td>{`${String(m.month).slice(0, 4)}-${String(m.month).slice(4)}`}</td>
                      <td className="num">{m.currency} {Number(m.amount).toLocaleString('en-IN')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="muted small" style={{ marginTop: 6 }}>Installs and ratings lag a few days. Revenue is estimated from the earnings reports and may lag a month; it shows only when those files are present.</p>
        </>
      ) : null}
    </div>
  );
}

/** Connect a Google Play service account by pasting its JSON key. */
function ConnectStore({ onClose, onDone }: { onClose: () => void; onDone: (id: string) => void }) {
  const toast = useToast();
  const [label, setLabel] = useState('Google Play');
  const [secret, setSecret] = useState('');
  const [bucket, setBucket] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await post<{ id: string }>('/api/v1/stores', { kind: 'google_play', label: label.trim() || 'Google Play', secret: secret.trim(), reportsBucket: bucket.trim() || null });
      toast('Google Play connected');
      onDone(r.id);
    } catch (e) {
      toast((e as Error).message, true);
      setBusy(false);
    }
  };
  return (
    <Modal title="Connect Google Play" onClose={onClose} footer={<button className="btn primary" disabled={busy || secret.trim().length < 20} onClick={save}>{busy ? 'Checking…' : 'Connect'}</button>}>
      <div className="modal-body stack">
        <p className="muted small" style={{ margin: 0 }}>
          In Google Play Console → Users and permissions, create a <b>service account</b> (via Google Cloud), grant it access to your app, enable the <b>Google Play Android Developer API</b>, download its <b>JSON key</b>, and paste it here. It’s stored encrypted and used only to read your releases and let CI publish.
        </p>
        <label className="field">
          Name
          <input value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label className="field">
          Service-account JSON
          <textarea rows={8} value={secret} placeholder='{ "type": "service_account", "client_email": "…", "private_key": "…" }' onChange={(e) => setSecret(e.target.value)} style={{ fontFamily: 'monospace', fontSize: 12 }} />
        </label>
        <label className="field">
          Reports bucket (optional, for installs / ratings / revenue)
          <input value={bucket} placeholder="pubsite_prod_1234567890" onChange={(e) => setBucket(e.target.value)} />
          <span className="muted small">Play Console → Download reports shows the Cloud Storage bucket. Grant the service account “Storage Object Viewer” on it. You can add this later too.</span>
        </label>
      </div>
    </Modal>
  );
}

export function ReleasesTab({ id, manage }: { id: string; manage: boolean }) {
  const key = ['agile', id];
  const { data: b } = useQuery({ queryKey: key, queryFn: () => get<Json>(`/api/v1/projects/${id}/agile`) });
  const { data: project } = useQuery({ queryKey: ['project', id], queryFn: () => get<Json>(`/api/v1/projects/${id}`) });
  const act = useAct([key]);
  const [edit, setEdit] = useState<Json | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  if (!b) return <Spinner />;
  const releases = b.releases as Json[];
  const milestones = (project?.milestones ?? []) as Json[];
  const mobile = ['mobile_app', 'mobile_game'].includes(String(project?.project?.product_type ?? project?.product_type ?? ''));
  return (
    <div className="stack">
      {mobile && <StorePanel id={id} manage={manage} />}
      {manage && (
        <div>
          <button className="btn primary" onClick={() => setEdit({})}>
            + New release
          </button>
        </div>
      )}
      {releases.length ? (
        <table className="data" data-export-title="Releases">
          <thead>
            <tr>
              <th>Release</th>
              <th>Kind</th>
              <th>Version</th>
              <th>Milestone</th>
              <th>Target</th>
              <th>Status</th>
              <th>Goes out to</th>
              <th className="num">Done</th>
            </tr>
          </thead>
          <tbody>
            {releases.map((r) => (
              <tr key={r.id} style={{ cursor: 'pointer' }} onClick={() => setOpen(r.id)}>
                <td>
                  <button type="button" className="link-btn" onClick={() => setOpen(r.id)}>
                    {r.name}
                  </button>
                </td>
                <td>
                  <span className={`chip ${TYPE_CHIP[r.release_type] ?? ''}`}>{RELEASE_TYPES.find((t) => t[0] === r.release_type)?.[1] ?? r.release_type}</span>
                </td>
                <td>{r.version ?? '—'}</td>
                <td className="small">{r.milestone ?? '—'}</td>
                <td>{r.released_at ? `Released ${date(r.released_at)}` : r.target_date ? date(r.target_date) : '—'}</td>
                <td>
                  <span className={`chip ${r.status === 'released' ? 'good' : r.status === 'in_progress' ? 'info' : ''}`}>{String(r.status).replace('_', ' ')}</span>
                </td>
                <td>
                  {((r.channels ?? []) as Json[]).map((c, i) => (
                    <span key={i} title={`${PLATFORM[c.platform]} — ${METHOD[c.method]} — ${CH_STATUS[c.status]?.[0]}`} style={{ marginRight: 4, opacity: c.status === 'done' ? 1 : 0.55 }}>
                      {ICON[c.platform]}
                    </span>
                  ))}
                  {!(r.channels ?? []).length && <span className="muted small">—</span>}
                </td>
                <td className="num">
                  {r.done_items}/{r.items}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <Empty title="No releases yet">Group finished stories and fixes into versions — major, minor, patch or hotfix — and track how each goes out: deployed, mailed, shared or published on the stores.</Empty>
      )}
      {edit && (
        <ReleaseForm
          projectId={id}
          r={edit}
          sprints={b.sprints as Json[]}
          milestones={milestones}
          onClose={() => setEdit(null)}
          onSave={async (body, remove) => {
            const res = remove
              ? await act(() => del(`/api/v1/projects/${id}/agile/releases/${edit.id}`), 'Deleted')
              : edit.id
                ? await act(() => put(`/api/v1/projects/${id}/agile/releases/${edit.id}`, body), 'Saved')
                : await act(() => post<Json>(`/api/v1/projects/${id}/agile/releases`, body), 'Release added');
            if (res) {
              setEdit(null);
              if (!edit.id && !remove && (res as Json).id) setOpen((res as Json).id);
            }
          }}
        />
      )}
      {open && <ReleaseDetail projectId={id} releaseId={open} manage={manage} onClose={() => setOpen(null)} onEdit={(r) => (setOpen(null), setEdit(r))} />}
    </div>
  );
}

/* ───────────────────────── create / edit ───────────────────────── */

function ReleaseForm({ projectId, r, sprints, milestones, onClose, onSave }: { projectId: string; r: Json; sprints: Json[]; milestones: Json[]; onClose: () => void; onSave: (b: Json, remove?: boolean) => void }) {
  const [f, setF] = useState({
    name: r.name ?? '',
    releaseType: r.release_type ?? 'minor',
    version: r.version ?? '',
    versionSource: r.version_source ?? '',
    targetDate: r.target_date ?? '',
    status: r.status ?? 'planned',
    milestoneId: r.milestone_id ?? '',
    sprintIds: (r.sprint_ids ?? []) as string[],
  });
  const [scan, setScan] = useState<Json | null>(null);
  const [scanning, setScanning] = useState(false);
  // a version that came from the code follows the kind of release until it is typed over
  const [auto, setAuto] = useState(false);
  const read = async (type = f.releaseType) => {
    setScanning(true);
    try {
      const v = scan ?? (await get<Json>(`/api/v1/projects/${projectId}/agile/release-version`));
      setScan(v);
      setF((x) => ({ ...x, version: v.next[type], versionSource: v.source ? `${v.source} (${v.current}) → ${type}` : `first ${type} release` }));
      setAuto(true);
    } finally {
      setScanning(false);
    }
  };
  const help = RELEASE_TYPES.find((t) => t[0] === f.releaseType)?.[2];
  return (
    <Modal
      title={r.id ? `Edit ${r.name}` : 'New release'}
      onClose={onClose}
      wide
      footer={
        <>
          {r.id && (
            <button className="btn danger" onClick={() => window.confirm('Delete this release?') && onSave({}, true)}>
              Delete
            </button>
          )}
          <button
            className="btn primary"
            disabled={!f.name.trim()}
            onClick={() =>
              onSave({
                name: f.name.trim(),
                releaseType: f.releaseType,
                version: f.version.trim() || null,
                versionSource: f.versionSource || null,
                targetDate: f.targetDate || null,
                status: f.status === 'released' ? undefined : f.status,
                milestoneId: f.milestoneId || null,
                sprintIds: f.sprintIds,
              })
            }
          >
            Save
          </button>
        </>
      }
    >
      <div className="modal-body stack">
        <div className="grid2">
          <label className="field">
            Name
            <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Multiplayer, November fixes" autoFocus />
          </label>
          <label className="field">
            Kind of release
            <select
              value={f.releaseType}
              onChange={(e) => {
                const t = e.target.value;
                setF({ ...f, releaseType: t, ...(auto && scan ? { version: scan.next[t], versionSource: scan.source ? `${scan.source} (${scan.current}) → ${t}` : `first ${t} release` } : {}) });
              }}
            >
              {RELEASE_TYPES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            <small className="muted">{help}</small>
          </label>
          <label className="field">
            Version
            <div className="row" style={{ gap: 6 }}>
              <input style={{ flex: 1 }} value={f.version} onChange={(e) => (setAuto(false), setF({ ...f, version: e.target.value, versionSource: '' }))} placeholder="e.g. 1.4.0" />
              <button type="button" className="btn sm" disabled={scanning} onClick={() => read()} title="Reads package.json, .csproj, pubspec.yaml, build.gradle, Info.plist… and the tags of the linked repository">
                {scanning ? 'Reading…' : 'Read from the code'}
              </button>
            </div>
            {scan && (
              <small className="muted">
                {scan.current ? (
                  <>
                    Now {scan.current} (from {scan.source}
                    {scan.repo ? `, ${scan.repo}` : ''}) → next {f.releaseType}: <b>{scan.next[f.releaseType]}</b>
                    {scan.files?.length > 1 ? ` · also ${scan.files.filter((x: Json) => x.source !== scan.source).map((x: Json) => `${x.source} ${x.version}`).join(', ')}` : ''}
                  </>
                ) : (
                  'No version found yet — starting from 0.0.0.'
                )}
                {scan.note ? ` ${scan.note}.` : ''}
              </small>
            )}
          </label>
          <label className="field">
            Target date
            <input type="date" value={f.targetDate} onChange={(e) => setF({ ...f, targetDate: e.target.value })} />
          </label>
          <label className="field">
            Milestone it delivers
            <select value={f.milestoneId} onChange={(e) => setF({ ...f, milestoneId: e.target.value })}>
              <option value="">— none —</option>
              {milestones.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                  {m.due_date ? ` (due ${date(m.due_date)})` : ''}
                </option>
              ))}
            </select>
          </label>
          {r.status !== 'released' && (
            <label className="field">
              Status
              <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
                <option value="planned">Planned</option>
                <option value="in_progress">In progress</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
          )}
        </div>
        <div className="field">
          Sprints that feed it
          {!sprints.length ? (
            <small className="muted">No sprints yet (Backlog & sprints).</small>
          ) : (
            <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
              {sprints.map((s) => (
                <label key={s.id} className="row small" style={{ gap: 4 }} title={s.release_id && s.release_id !== r.id ? 'Feeds another release now; ticking moves it here' : undefined}>
                  <input type="checkbox" checked={f.sprintIds.includes(s.id)} onChange={(e) => setF({ ...f, sprintIds: e.target.checked ? [...f.sprintIds, s.id] : f.sprintIds.filter((x) => x !== s.id) })} />
                  {s.name} <span className="muted">({date(s.start_date)} – {date(s.end_date)})</span>
                  {s.release_id && s.release_id !== r.id ? <span className="muted">· in another release</span> : null}
                </label>
              ))}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}

/* ───────────────────────── one release ───────────────────────── */

function ReleaseDetail({ projectId, releaseId, manage, onClose, onEdit }: { projectId: string; releaseId: string; manage: boolean; onClose: () => void; onEdit: (r: Json) => void }) {
  const key = ['release', releaseId];
  const { data: r, refetch } = useQuery({ queryKey: key, queryFn: () => get<Json>(`/api/v1/projects/${projectId}/agile/releases/${releaseId}`) });
  const { data: board } = useQuery({ queryKey: ['agile', projectId], queryFn: () => get<Json>(`/api/v1/projects/${projectId}/agile`) });
  const act = useAct([key, ['agile', projectId]]);
  const [notes, setNotes] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  if (!r) return null;
  const listed = (board?.releases as Json[] | undefined)?.find((x) => x.id === releaseId);
  const done = (r.items as Json[]).filter((i) => i.status === 'done').length;
  return (
    <Modal
      title={`${r.name}${r.version ? ` — ${r.version}` : ''}`}
      onClose={onClose}
      xl
      footer={
        <>
          <button
            className="btn"
            onClick={async () => {
              const n = r.notes ? { notes: r.notes } : await get<Json>(`/api/v1/projects/${projectId}/agile/releases/${r.id}/notes`);
              setNotes(n.notes);
            }}
          >
            Release notes
          </button>
          {manage && r.status !== 'released' && (
            <button className="btn" onClick={() => onEdit({ ...r, sprint_ids: listed?.sprint_ids ?? (r.sprints as Json[]).map((s) => s.id) })}>
              Edit
            </button>
          )}
          {manage && r.status !== 'released' && (
            <button
              className="btn primary"
              onClick={async () => {
                if (!confirm(`Mark ${r.name}${r.version ? ` ${r.version}` : ''} released today? Unfinished work leaves the release.`)) return;
                if (await act(() => post(`/api/v1/projects/${projectId}/agile/releases/${r.id}/release`, {}), 'Released')) refetch();
              }}
            >
              Mark released
            </button>
          )}
        </>
      }
    >
      <div className="modal-body stack">
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className={`chip ${TYPE_CHIP[r.release_type] ?? ''}`}>{RELEASE_TYPES.find((t) => t[0] === r.release_type)?.[1]}</span>
          <span className={`chip ${r.status === 'released' ? 'good' : r.status === 'in_progress' ? 'info' : ''}`}>{r.status === 'released' ? `Released ${date(r.released_at)}` : String(r.status).replace('_', ' ')}</span>
          {r.target_date && r.status !== 'released' && <span className="chip">Target {date(r.target_date)}</span>}
          {r.milestone && <span className="chip">Milestone: {r.milestone}</span>}
          {(r.sprints as Json[]).map((s) => (
            <span key={s.id} className="chip">
              {s.name}
            </span>
          ))}
          {r.version_source && <span className="small muted">Version from {r.version_source}</span>}
        </div>

        <section>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <h4 style={{ margin: '0 0 6px' }}>How it reaches people</h4>
            {manage && (
              <button className="btn sm primary" onClick={() => setAdding(true)}>
                + Add a channel
              </button>
            )}
          </div>
          {!(r.channels as Json[]).length ? (
            <p className="small muted" style={{ margin: 0 }}>
              Add each way it goes out: deployed to the website, an installer mailed or shared on Google Drive / OneDrive / SharePoint, Google Play, TestFlight and the App Store. Each comes with a checklist of what it needs.
            </p>
          ) : (
            <div className="stack" style={{ gap: 8 }}>
              {(r.channels as Json[]).map((c) => (
                <Channel key={c.id} projectId={projectId} release={r} c={c} manage={manage} onChanged={() => refetch()} />
              ))}
            </div>
          )}
        </section>

        {!!(r.runbook as Json[] | undefined)?.length && (
          <section>
            <h4 style={{ margin: '0 0 6px' }}>Run on your machine</h4>
            <p className="small muted" style={{ margin: '0 0 8px' }}>These steps can’t run in the cloud (the installer is built and signed on your Windows machine). Run them there — they’re generated for this release and travel with every release.</p>
            <div className="stack" style={{ gap: 8 }}>
              {(r.runbook as Json[]).map((s, i) => (
                <div key={i} className="stack" style={{ gap: 4, border: '1px solid var(--line)', borderRadius: 8, padding: 10 }}>
                  <b className="small">{s.title}</b>
                  {(s.commands as string[]).map((cmd, j) => (
                    <div key={j} className="row" style={{ gap: 6, alignItems: 'center' }}>
                      <code style={{ flex: 1, background: 'var(--bg-subtle, #f4f4f5)', padding: '6px 8px', borderRadius: 6, fontSize: 12, overflowX: 'auto', whiteSpace: 'pre' }}>{cmd}</code>
                      <button type="button" className="btn sm ghost" title="Copy" onClick={() => navigator.clipboard?.writeText(cmd)}>
                        Copy
                      </button>
                    </div>
                  ))}
                  <small className="muted">{s.note}</small>
                </div>
              ))}
            </div>
          </section>
        )}

        <section>
          <h4 style={{ margin: '0 0 6px' }}>
            Work in it ({done}/{(r.items as Json[]).length} done)
          </h4>
          {!(r.items as Json[]).length ? (
            <p className="small muted" style={{ margin: 0 }}>Nothing yet — set the release on stories, bugs and tasks in Backlog & sprints.</p>
          ) : (
            <ul className="small" style={{ margin: 0, paddingLeft: 18, columns: 2 }}>
              {(r.items as Json[]).map((i) => (
                <li key={i.id} style={{ textDecoration: i.status === 'cancelled' ? 'line-through' : undefined }}>
                  {i.status === 'done' ? '✓ ' : ''}
                  {i.work_key ? `${i.work_key}-${i.task_number}` : `#${i.task_number}`} {i.name} <span className="muted">({i.work_type})</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      {adding && <ChannelForm projectId={projectId} release={r} onClose={() => setAdding(false)} onSaved={() => (setAdding(false), refetch())} />}
      {notes !== null && (
        <Modal
          title={`Release notes — ${r.name}`}
          onClose={() => setNotes(null)}
          wide
          footer={
            <>
              <button className="btn" onClick={() => navigator.clipboard?.writeText(notes)}>
                Copy
              </button>
              {manage && r.status !== 'released' && (
                <button className="btn primary" onClick={async () => (await act(() => put(`/api/v1/projects/${projectId}/agile/releases/${r.id}`, { name: r.name, version: r.version, targetDate: r.target_date, notes }), 'Notes saved')) && setNotes(null)}>
                  Save notes
                </button>
              )}
            </>
          }
        >
          <div className="modal-body" style={{ display: 'block' }}>
            <textarea style={{ width: '100%', minHeight: 320, fontFamily: 'ui-monospace, monospace' }} readOnly={!manage || r.status === 'released'} value={notes} onChange={(e) => setNotes(e.target.value)} />
            <p className="small muted">Written from the finished stories (New), bugs (Fixed) and tasks (Improved) in the release. Use them in the store listing’s “What’s new” and in the mail to users.</p>
          </div>
        </Modal>
      )}
    </Modal>
  );
}

function Channel({ projectId, release, c, manage, onChanged }: { projectId: string; release: Json; c: Json; manage: boolean; onChanged: () => void }) {
  const act = useAct([['agile', projectId]]);
  const [edit, setEdit] = useState(false);
  const [st, cls] = CH_STATUS[c.status] ?? ['', ''];
  const list = (c.checklist ?? []) as { label: string; done: boolean }[];
  const ticked = list.filter((x) => x.done).length;
  const save = (p: Json) =>
    act(
      () =>
        put(`/api/v1/projects/${projectId}/agile/releases/${release.id}/channels/${c.id}`, {
          platform: c.platform,
          method: c.method,
          target: c.target,
          url: c.url,
          buildRef: c.build_ref,
          recipients: c.recipients,
          notes: c.notes,
          ...p,
        }),
    ).then((r) => r !== null && onChanged());
  const mail = c.method === 'email' && c.recipients
    ? `mailto:${encodeURIComponent(String(c.recipients).replace(/\s*[;\n]\s*/g, ','))}?subject=${encodeURIComponent(`${release.name}${release.version ? ` ${release.version}` : ''} — new version`)}&body=${encodeURIComponent(
        `Hello,\n\nThe new version ${release.version ?? ''} is ready.${c.url ? `\n\nDownload: ${c.url}` : '\n\n(The installer is attached.)'}\n\nInstall: close the old version, run the installer, and open the app.\n\nRegards`,
      )}`
    : null;
  return (
    <div className="panel" style={{ padding: 10 }}>
      <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: 20 }}>{ICON[c.platform]}</span>
          <b>
            {PLATFORM[c.platform]} — {METHOD[c.method]}
          </b>
          {c.target && <span className="small muted">{c.target}</span>}
          {c.build_ref && <span className="chip">{c.build_ref}</span>}
          <span className={`chip ${cls}`}>{st}</span>
          {list.length > 0 && (
            <span className="small muted">
              {ticked}/{list.length} steps
            </span>
          )}
        </div>
        {manage && (
          <div className="row" style={{ gap: 6 }}>
            {c.method === 'google_drive' && <DrivePublish projectId={projectId} release={release} c={c} onDone={onChanged} />}
            <select value={c.status} onChange={(e) => save({ status: e.target.value })} aria-label="Status">
              {Object.entries(CH_STATUS).map(([k, [l]]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
            <button className="btn sm ghost" onClick={() => setEdit(true)}>
              Edit
            </button>
          </div>
        )}
      </div>
      <div className="row small" style={{ gap: 12, flexWrap: 'wrap', marginTop: 6 }}>
        {c.url && (
          <a href={c.url} target="_blank" rel="noreferrer">
            {URL_LABEL[c.method] ?? 'Link'} ↗
          </a>
        )}
        {(c.files as Json[]).map((f) => (
          <a key={f.id} href={f.url}>
            📎 {f.name}
          </a>
        ))}
        {c.recipients && <span className="muted">To: {c.recipients}</span>}
        {mail && (
          <a className="btn sm" href={mail}>
            Write the mail
          </a>
        )}
        {c.done_at && <span className="muted">Done {date(c.done_at)}</span>}
      </div>
      {list.length > 0 && (
        <ul style={{ listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: 2 }} className="small">
          {list.map((x, i) => (
            <li key={i}>
              <label className="row" style={{ gap: 6 }}>
                <input type="checkbox" disabled={!manage} checked={x.done} onChange={(e) => save({ checklist: list.map((y, j) => (j === i ? { ...y, done: e.target.checked } : y)) })} />
                <span style={{ textDecoration: x.done ? 'line-through' : undefined, opacity: x.done ? 0.7 : 1 }}>{x.label}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {c.notes && <div className="small muted" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{c.notes}</div>}
      {edit && <ChannelForm projectId={projectId} release={release} c={c} onClose={() => setEdit(false)} onSaved={() => (setEdit(false), onChanged())} />}
    </div>
  );
}

/** Upload the build to Drive, set who can open it, and WhatsApp the link to the recipient — in one go. */
function DrivePublish({ projectId, release, c, onDone }: { projectId: string; release: Json; c: Json; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const ready = c.drive_account_id && c.recipient_id && ((c.files as Json[])?.length || c.url);
  const publish = async () => {
    const who = c.recipients ? ` to ${c.recipients}` : '';
    if (!confirm(`Upload this build to Google Drive, share it ${c.contains_client_data ? 'with the recipient only' : c.share_access === 'public' ? 'as a public link' : 'with the recipient only'}, and send the link${who} on WhatsApp?`)) return;
    setBusy(true);
    try {
      const r = await post<{ link: string; whatsapp: string; sharedWith: string }>(`/api/v1/projects/${projectId}/agile/releases/${release.id}/channels/${c.id}/publish`, {});
      toast(`Shared with ${r.sharedWith}. WhatsApp: ${r.whatsapp === 'sent' ? 'sent ✓' : r.whatsapp}`);
      onDone();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button className="btn sm primary" disabled={busy || !ready} title={ready ? 'Upload, share and send on WhatsApp' : 'Set the Google account, the recipient, and attach the build (or give its Drive link) first'} onClick={publish}>
      {busy ? 'Publishing…' : c.delivered_at ? 'Re-send' : 'Publish & send'}
    </button>
  );
}

const RECIPIENT_TYPES: [string, string][] = [
  ['contact', 'Contact'],
  ['account', 'Company'],
  ['lead', 'Lead'],
];

/** Pick the already-linked person the Drive link is sent to on WhatsApp. */
function RecipientPicker({ projectId, object, id, name, onPick }: { projectId: string; object: string; id: string; name: string; onPick: (object: string, id: string, name: string) => void }) {
  const [q, setQ] = useState('');
  const res = useQuery({
    queryKey: ['recipient', object, q],
    queryFn: () => get<{ items: Json[] }>(`/api/v1/records/${object}?q=${encodeURIComponent(q)}&limit=8`),
    enabled: q.trim().length >= 2,
  });
  void projectId;
  const label = (r: Json) => r.full_name ?? r.name ?? r.company_name ?? [r.first_name, r.last_name].filter(Boolean).join(' ') ?? r.title ?? r.id;
  return (
    <div className="field">
      Send the link to (on WhatsApp)
      {id ? (
        <div className="row" style={{ gap: 8 }}>
          <span className="chip">👤 {name || 'Selected'}</span>
          <button type="button" className="btn sm ghost" onClick={() => onPick(object, '', '')}>
            Change
          </button>
        </div>
      ) : (
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <select value={object} onChange={(e) => onPick(e.target.value, '', '')} style={{ width: 'auto' }}>
            {RECIPIENT_TYPES.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
          <input value={q} placeholder="Search by name…" onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 160 }} />
        </div>
      )}
      {!id && q.trim().length >= 2 && (
        <div className="stack" style={{ gap: 2, marginTop: 4 }}>
          {(res.data?.items ?? []).map((r) => (
            <button key={r.id} type="button" className="btn sm ghost" style={{ justifyContent: 'flex-start' }} onClick={() => (onPick(object, r.id, String(label(r))), setQ(''))}>
              {label(r)} {(r.phone ?? r.mobile) ? <span className="muted small">· {r.phone ?? r.mobile}</span> : <span className="muted small">· no phone</span>}
            </button>
          ))}
          {res.data && !res.data.items.length && <span className="muted small">No match</span>}
        </div>
      )}
      <small className="muted">The link is sent to their WhatsApp number. A restricted Drive share also needs their e-mail on the record.</small>
    </div>
  );
}

function ChannelForm({ projectId, release, c, onClose, onSaved }: { projectId: string; release: Json; c?: Json; onClose: () => void; onSaved: () => void }) {
  const act = useAct([['agile', projectId]]);
  const toast = useToast();
  const [f, setF] = useState({
    platform: c?.platform ?? 'web',
    method: c?.method ?? 'deploy',
    target: c?.target ?? '',
    url: c?.url ?? '',
    buildRef: c?.build_ref ?? '',
    recipients: c?.recipients ?? '',
    notes: c?.notes ?? '',
    status: c?.status ?? 'planned',
    files: ((c?.files ?? []) as Json[]).map((x) => ({ id: x.id, name: x.name })),
    driveAccountId: c?.drive_account_id ?? '',
    driveFolderId: c?.drive_folder_id ?? '',
    containsClientData: c?.contains_client_data ?? true,
    shareAccess: c?.share_access ?? 'restricted',
    recipientObject: c?.recipient_object ?? 'contact',
    recipientId: c?.recipient_id ?? '',
    recipientName: c?.recipients ?? '',
  });
  const [busy, setBusy] = useState(false);
  const isDrive = f.method === 'google_drive';
  const driveAccounts = useQuery({ queryKey: ['drive-accounts', projectId], queryFn: () => get<{ items: Json[] }>(`/api/v1/projects/${projectId}/agile/drive-accounts`), enabled: isDrive });
  const methods = METHODS_FOR[f.platform] ?? Object.keys(METHOD);
  const [tl, tp] = TARGET_LABEL[f.method] ?? TARGET_LABEL.other!;
  const shares = ['email', 'google_drive', 'onedrive', 'sharepoint', 'download_link', 'testflight'].includes(f.method);
  const files = ['email', 'google_drive', 'onedrive', 'sharepoint', 'download_link', 'play_store', 'app_store', 'microsoft_store', 'other'].includes(f.method);
  const remove = async () => {
    if (!c || !confirm('Remove this channel?')) return;
    if (await act(() => del(`/api/v1/projects/${projectId}/agile/releases/${release.id}/channels/${c.id}`), 'Removed')) onSaved();
  };
  return (
    <Modal
      title={c ? `${PLATFORM[c.platform]} — ${METHOD[c.method]}` : 'How does it go out?'}
      onClose={onClose}
      wide
      footer={
        <>
          {c && (
            <button className="btn danger" onClick={remove}>
              Remove
            </button>
          )}
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              const body: Json = { platform: f.platform, method: f.method, target: f.target.trim() || null, url: f.url.trim() || null, buildRef: f.buildRef.trim() || null, recipients: f.recipients.trim() || null, notes: f.notes.trim() || null, status: f.status, fileIds: f.files.map((x) => x.id) };
              if (isDrive)
                Object.assign(body, {
                  driveAccountId: f.driveAccountId || null,
                  driveFolderId: f.driveFolderId.trim() || null,
                  containsClientData: f.containsClientData,
                  shareAccess: f.containsClientData ? 'restricted' : f.shareAccess,
                  recipientObject: f.recipientId ? f.recipientObject : null,
                  recipientId: f.recipientId || null,
                });
              const r = await act(() => (c ? put(`/api/v1/projects/${projectId}/agile/releases/${release.id}/channels/${c.id}`, body) : post(`/api/v1/projects/${projectId}/agile/releases/${release.id}/channels`, body)), c ? 'Saved' : 'Channel added');
              setBusy(false);
              if (r) onSaved();
            }}
          >
            Save
          </button>
        </>
      }
    >
      <div className="modal-body stack">
        <div className="grid2">
          <label className="field">
            Platform
            <select value={f.platform} onChange={(e) => setF({ ...f, platform: e.target.value, method: (METHODS_FOR[e.target.value] ?? ['other'])[0]! })}>
              {Object.entries(PLATFORM).map(([k, l]) => (
                <option key={k} value={k}>
                  {ICON[k]} {l}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            How
            <select value={f.method} onChange={(e) => setF({ ...f, method: e.target.value })}>
              {methods.map((m) => (
                <option key={m} value={m}>
                  {METHOD[m]}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            {tl}
            <input value={f.target} placeholder={tp} onChange={(e) => setF({ ...f, target: e.target.value })} />
          </label>
          <label className="field">
            {URL_LABEL[f.method] ?? 'Shared link'}
            <input value={f.url} placeholder="https://…" onChange={(e) => setF({ ...f, url: e.target.value })} />
          </label>
          <label className="field">
            {BUILD_LABEL[f.method] ?? 'Build / file version'}
            <input value={f.buildRef} placeholder={release.version ?? ''} onChange={(e) => setF({ ...f, buildRef: e.target.value })} />
          </label>
          <label className="field">
            Status
            <select value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
              {Object.entries(CH_STATUS).map(([k, [l]]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        </div>
        {isDrive && (
          <div className="stack" style={{ gap: 10, border: '1px solid var(--line)', borderRadius: 8, padding: 12 }}>
            <b className="small">Automatic delivery — upload to Google Drive and send the link on WhatsApp</b>
            <div className="grid2">
              <label className="field">
                Google account
                <select value={f.driveAccountId} onChange={(e) => setF({ ...f, driveAccountId: e.target.value })}>
                  <option value="">{driveAccounts.isLoading ? 'Loading…' : 'Choose a connected account…'}</option>
                  {(driveAccounts.data?.items ?? []).map((a) => (
                    <option key={a.id} value={a.id} disabled={!a.hasDrive}>
                      {a.email}
                      {a.hasDrive ? '' : ' — reconnect for Drive'}
                    </option>
                  ))}
                </select>
                {driveAccounts.isError && <small className="muted" style={{ color: 'var(--bad)' }}>Couldn’t load accounts — is the app updated and restarted?</small>}
                {driveAccounts.data && !driveAccounts.data.items.length && (
                  <small className="muted">
                    No Google account is connected. Connect a Google (Gmail) account under <a href="/account">My account → Mailboxes</a>, then it appears here. An Outlook/Microsoft account can’t upload to Google Drive.
                  </small>
                )}
                {!!driveAccounts.data?.items.length && driveAccounts.data.items.every((a) => !a.hasDrive) && (
                  <small className="muted">Your Google account was connected before Drive was enabled — reconnect it in My account → Mailboxes to grant Drive access.</small>
                )}
              </label>
              <label className="field">
                Folder in Drive (optional)
                <input value={f.driveFolderId} placeholder="Drive folder ID (blank = My Drive)" onChange={(e) => setF({ ...f, driveFolderId: e.target.value })} />
              </label>
            </div>
            <label className="row" style={{ gap: 8 }}>
              <input type="checkbox" checked={f.containsClientData} onChange={(e) => setF({ ...f, containsClientData: e.target.checked, shareAccess: e.target.checked ? 'restricted' : f.shareAccess })} />
              <span className="small">This build includes client data (e.g. the member database)</span>
            </label>
            <div className="field">
              Who can open it
              <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
                <label className="row small" style={{ gap: 6, fontWeight: 400 }}>
                  <input type="radio" checked={f.shareAccess === 'restricted'} onChange={() => setF({ ...f, shareAccess: 'restricted' })} />
                  Only the person below (signed in)
                </label>
                <label className="row small" style={{ gap: 6, fontWeight: 400, opacity: f.containsClientData ? 0.5 : 1 }}>
                  <input type="radio" disabled={f.containsClientData} checked={f.shareAccess === 'public' && !f.containsClientData} onChange={() => setF({ ...f, shareAccess: 'public' })} />
                  Anyone with the link
                </label>
              </div>
              {f.containsClientData && <small className="muted">A build with client data can only be shared with the chosen person — a public link to those records isn’t allowed.</small>}
            </div>
            <RecipientPicker
              projectId={projectId}
              object={f.recipientObject}
              id={f.recipientId}
              name={f.recipientName}
              onPick={(o, id, name) => setF({ ...f, recipientObject: o, recipientId: id, recipientName: name })}
            />
          </div>
        )}
        {shares && !isDrive && (
          <label className="field">
            {f.method === 'testflight' ? 'Testers (emails)' : 'Sent / shared to (emails, one per line)'}
            <textarea rows={2} value={f.recipients} onChange={(e) => setF({ ...f, recipients: e.target.value })} placeholder="deepak@fci.gov.in" />
          </label>
        )}
        {files && (
          <div className="field">
            {f.method === 'play_store' ? 'App bundle (.aab) / APK' : f.method === 'app_store' ? 'Build (.ipa), if kept here' : 'Installer and files (.exe, .msi, .dmg, .apk, .zip…)'}
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              {f.files.map((x) => (
                <span key={x.id} className="chip">
                  📎 {x.name}{' '}
                  <button type="button" className="link-btn small" onClick={() => setF({ ...f, files: f.files.filter((y) => y.id !== x.id) })}>
                    ×
                  </button>
                </span>
              ))}
              <label className="btn sm">
                {busy ? 'Uploading…' : 'Attach a file'}
                <input
                  type="file"
                  hidden
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    e.target.value = '';
                    if (!file) return;
                    if (file.size > 25 * 1024 * 1024) return toast('Files up to 25 MB — share bigger installers on Drive / OneDrive / SharePoint and paste the link', true);
                    setBusy(true);
                    try {
                      const up = await upload<{ id: string; name: string }>(`/api/v1/files?object=project&id=${projectId}&allowBinary=1&name=${encodeURIComponent(file.name)}&description=${encodeURIComponent(`Release ${release.name} ${release.version ?? ''}`.trim())}`, file);
                      setF((x) => ({ ...x, files: [...x.files, { id: up.id, name: up.name ?? file.name }] }));
                    } catch (err) {
                      toast((err as Error).message, true);
                    } finally {
                      setBusy(false);
                    }
                  }}
                />
              </label>
            </div>
            <small className="muted">Up to 25 MB each. Bigger installers: share them on Google Drive / OneDrive / SharePoint and paste the link above.</small>
          </div>
        )}
        <label className="field">
          Notes
          <textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder={f.method === 'play_store' ? 'e.g. Rolled out to 20% first' : ''} />
        </label>
        {!c && <p className="small muted" style={{ margin: 0 }}>It starts with a checklist of what this way usually needs — tick the steps as they are done.</p>}
      </div>
    </Modal>
  );
}
