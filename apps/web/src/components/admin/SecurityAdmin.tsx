import { poll } from '../../lib/autorefresh';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { del, download, get, patch, post, put } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { setAutoRefresh } from '../../lib/autorefresh';
import { date, number, relative } from '../../lib/format';
import { useMeta, useUsers } from '../../lib/hooks';
import { describeFilter, type Filter, FilterBuilder } from '../ListTools';
import { Empty, Modal, Spinner, useToast } from '../ui';
import { Guide, SetUpKeysLink } from './ConnectionKeys';

type Json = Record<string, any>;

// ------------------------------------------------------------------------------------- security policy
export function SecurityPolicyTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { me, reload } = useAuth();
  const { data } = useQuery({
    queryKey: ['admin-security'],
    queryFn: () =>
      get<{ policy: { requireMfa: boolean; ipAllowlist: string[]; countries: string[]; idleLogoutMin: number | null }; stats: { users: number; mfa: number; invited: number }; mailer: boolean; you: { ip: string | null; country: string | null } }>('/api/admin/security'),
  });
  if (!data) return <Spinner />;
  const pct = data.stats.users ? Math.round((data.stats.mfa / data.stats.users) * 100) : 0;
  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <div className="kpis">
        <div className="panel kpi">
          <div className="l">Active people</div>
          <div className="v">{data.stats.users}</div>
        </div>
        <div className="panel kpi">
          <div className="l">Using two-factor</div>
          <div className="v">
            {data.stats.mfa} <span className="muted small">({pct}%)</span>
          </div>
        </div>
        <div className="panel kpi">
          <div className="l">Invitations pending</div>
          <div className="v">{data.stats.invited}</div>
        </div>
      </div>
      <section className="panel">
        <div className="panel-body stack">
          <label className="row" style={{ alignItems: 'flex-start' }}>
            <span className="switch" style={{ marginTop: 2 }}>
              <input
                type="checkbox"
                checked={data.policy.requireMfa}
                onChange={async (e) => {
                  try {
                    await put('/api/admin/security', { requireMfa: e.target.checked });
                    toast(e.target.checked ? 'Two-factor sign-in is now required' : 'Two-factor sign-in is optional');
                    qc.invalidateQueries({ queryKey: ['admin-security'] });
                  } catch (err) {
                    toast((err as Error).message, true);
                  }
                }}
                aria-label="Require two-factor sign-in"
              />
              <span />
            </span>
            <span>
              <b>Require two-factor sign-in for everyone</b>
              <div className="muted small">People without it are asked to set it up before they can use SanchalanOS. API keys are not affected.</div>
              {!me?.security?.mfaEnabled && (
                <div className="small" style={{ marginTop: 4 }}>
                  Turn it on for yourself first in <Link to="/account">My account</Link>.
                </div>
              )}
            </span>
          </label>
          <hr className="sep" />
          <label className="stack" style={{ gap: 4 }}>
            <b>Automatically sign out after inactivity</b>
            <div className="muted small">Idle sessions end on their own to save database and server cost. Sessions never end while a task is running, and a person can still sign back in. 0 turns it off.</div>
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input
                type="number"
                min={0}
                max={240}
                defaultValue={data.policy.idleLogoutMin ?? 5}
                style={{ width: 100 }}
                onBlur={async (e) => {
                  const v = Math.max(0, Math.min(240, Math.round(Number(e.target.value) || 0)));
                  try {
                    await put('/api/admin/security', { idleLogoutMin: v });
                    toast(v === 0 ? 'Automatic sign-out is off' : `People are signed out after ${v} min idle`);
                    qc.invalidateQueries({ queryKey: ['admin-security'] });
                  } catch (err) {
                    toast((err as Error).message, true);
                  }
                }}
                aria-label="Minutes of inactivity before sign-out"
              />
              <span className="muted small">minutes of inactivity (0 = never)</span>
            </div>
          </label>
          <hr className="sep" />
          <label className="row" style={{ alignItems: 'flex-start' }}>
            <span className="switch" style={{ marginTop: 2 }}>
              <input
                type="checkbox"
                checked={me?.ui?.autoRefresh !== false}
                onChange={async (e) => {
                  const on = e.target.checked;
                  try {
                    await patch('/api/admin/tenant', { settings: { ui: { autoRefresh: on } } });
                    setAutoRefresh(on);
                    toast(on ? 'Live auto-refresh is on' : 'Live auto-refresh is off — pages load once and refresh when reopened');
                    await reload();
                    qc.invalidateQueries();
                  } catch (err) {
                    toast((err as Error).message, true);
                  }
                }}
                aria-label="Automatically refresh data in the background"
              />
              <span />
            </span>
            <span>
              <b>Refresh data automatically in the background</b>
              <div className="muted small">
                When on, open pages re-fetch on a timer so numbers stay live. Turn it off to cut Cloudflare Worker and
                Neon database calls — pages then load once and refresh when you reopen or switch to them, or on a manual
                reload. Applies to everyone in the workspace; it takes effect as each person's pages reload.
              </div>
            </span>
          </label>
          <hr className="sep" />
          <div>
            <b>Always on</b>
            <ul className="muted small" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              <li>Passwords: at least 10 characters with mixed character types, stored as PBKDF2 hashes.</li>
              <li>Five wrong passwords lock the account for 15 minutes; every attempt is in the audit log.</li>
              <li>Sessions rotate on every refresh; a reused refresh token signs that device out.</li>
              <li>Every workspace is isolated by Postgres row-level security.</li>
              <li>Email delivery for invitations: {data.mailer ? 'configured' : <>not configured — links are shown to admins instead (<SetUpKeysLink group="mail">Platform email is off.</SetUpKeysLink>)</>}.</li>
            </ul>
          </div>
        </div>
      </section>
      <NetworkPolicy policy={data.policy} you={data.you} />
      <SsoConnections />
      <ScimProvisioning />
      {me?.user.isOwner && <Backups />}
    </div>
  );
}

type SsoConn = { id: string; label: string; protocol: 'oidc' | 'saml'; issuer: string | null; client_id: string | null; saml_entity_id: string | null; saml_sso_url: string | null; enabled: boolean; auto_provision: boolean; allowed_domains: string[]; has_secret: boolean; has_cert: boolean };

/** Single sign-on (OIDC or SAML) — optional per workspace; password + authenticator stays the default. */
function SsoConnections() {
  const { data, refetch } = useQuery({ queryKey: ['sso-connections'], queryFn: () => get<{ items: SsoConn[] }>('/api/v1/sso-connections') });
  const [edit, setEdit] = useState<SsoConn | 'new' | null>(null);
  const toast = useToast();
  return (
    <section className="panel">
      <div className="panel-head row between">
        <div>
          <h3>Single sign-on (SSO)</h3>
          <p className="muted small">Let your team sign in with your identity provider — OIDC (Microsoft Entra, Google Workspace, Okta or any OIDC provider) or SAML 2.0. Optional — password + authenticator still works for everyone.</p>
        </div>
        <button className="btn sm" onClick={() => setEdit('new')}>Add provider</button>
      </div>
      <div className="panel-body stack">
        {!data ? (
          <Spinner />
        ) : data.items.length === 0 ? (
          <p className="muted small">No SSO providers configured.</p>
        ) : (
          <table className="data">
            <thead><tr><th>Name</th><th>Type</th><th>Issuer / Entity ID</th><th>Status</th><th /></tr></thead>
            <tbody>
              {data.items.map((s) => (
                <tr key={s.id}>
                  <td>{s.label}</td>
                  <td className="small">{s.protocol === 'saml' ? 'SAML 2.0' : 'OIDC'}</td>
                  <td className="small muted">{s.protocol === 'saml' ? s.saml_entity_id : s.issuer}</td>
                  <td>{s.enabled ? <span className="chip good">Enabled</span> : <span className="chip">Off</span>}{s.auto_provision && <span className="chip">auto-provision</span>}</td>
                  <td className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                    <button className="btn sm ghost" onClick={() => setEdit(s)}>Edit</button>
                    <button className="btn sm ghost" onClick={async () => { if (confirm(`Remove SSO provider "${s.label}"?`)) { try { await del(`/api/v1/sso-connections/${s.id}`); refetch(); } catch (e) { toast((e as Error).message, true); } } }}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {edit && <SsoForm conn={edit === 'new' ? null : edit} onClose={() => { setEdit(null); refetch(); }} />}
    </section>
  );
}

function SsoForm({ conn, onClose }: { conn: SsoConn | null; onClose: () => void }) {
  const [f, setF] = useState({
    label: conn?.label ?? '',
    protocol: conn?.protocol ?? ('oidc' as 'oidc' | 'saml'),
    issuer: conn?.issuer ?? '',
    clientId: conn?.client_id ?? '',
    clientSecret: '',
    samlEntityId: conn?.saml_entity_id ?? '',
    samlSsoUrl: conn?.saml_sso_url ?? '',
    samlCert: '',
    enabled: conn?.enabled ?? false,
    autoProvision: conn?.auto_provision ?? false,
    allowedDomains: (conn?.allowed_domains ?? []).join(', '),
  });
  const toast = useToast();
  const origin = window.location.origin;
  const isSaml = f.protocol === 'saml';
  const ready = isSaml
    ? !!f.label.trim() && !!f.samlEntityId.trim() && !!f.samlSsoUrl.trim() && (!!f.samlCert.trim() || !!conn?.has_cert)
    : !!f.label.trim() && !!f.issuer.trim() && !!f.clientId.trim();
  return (
    <Modal
      title={conn ? 'Edit SSO provider' : 'Add SSO provider'}
      onClose={onClose}
      footer={
        <button
          className="btn primary"
          disabled={!ready}
          onClick={async () => {
            try {
              const body = isSaml
                ? {
                    label: f.label.trim(),
                    protocol: 'saml' as const,
                    samlEntityId: f.samlEntityId.trim(),
                    samlSsoUrl: f.samlSsoUrl.trim(),
                    samlCert: f.samlCert.trim() || undefined,
                    enabled: f.enabled,
                    autoProvision: f.autoProvision,
                    allowedDomains: f.allowedDomains.split(',').map((d) => d.trim()).filter(Boolean),
                  }
                : {
                    label: f.label.trim(),
                    protocol: 'oidc' as const,
                    issuer: f.issuer.trim(),
                    clientId: f.clientId.trim(),
                    clientSecret: f.clientSecret.trim() || undefined,
                    enabled: f.enabled,
                    autoProvision: f.autoProvision,
                    allowedDomains: f.allowedDomains.split(',').map((d) => d.trim()).filter(Boolean),
                  };
              if (conn) await put(`/api/v1/sso-connections/${conn.id}`, body);
              else await post('/api/v1/sso-connections', body);
              toast('Saved');
              onClose();
            } catch (e) {
              toast((e as Error).message, true);
            }
          }}
        >
          Save
        </button>
      }
    >
      <div className="modal-body stack">
        <label className="field">Name<input value={f.label} onChange={(e) => setF({ ...f, label: e.target.value })} placeholder="e.g. Company Microsoft 365" /></label>
        <label className="field">Protocol
          <select value={f.protocol} onChange={(e) => setF({ ...f, protocol: e.target.value as 'oidc' | 'saml' })} disabled={!!conn}>
            <option value="oidc">OIDC (recommended)</option>
            <option value="saml">SAML 2.0</option>
          </select>
          {conn && <span className="muted small">The protocol can't be changed on an existing provider — remove and re-add to switch.</span>}
        </label>
        {isSaml ? (
          <>
            <label className="field">IdP Entity ID (Issuer)<input value={f.samlEntityId} onChange={(e) => setF({ ...f, samlEntityId: e.target.value })} placeholder="https://sts.windows.net/<tenant>/" /><span className="muted small">The EntityID your IdP uses as the SAML Issuer.</span></label>
            <label className="field">IdP Sign-on URL<input value={f.samlSsoUrl} onChange={(e) => setF({ ...f, samlSsoUrl: e.target.value })} placeholder="https://login.microsoftonline.com/<tenant>/saml2" /></label>
            <label className="field">IdP signing certificate (PEM or base64)<textarea rows={4} value={f.samlCert} onChange={(e) => setF({ ...f, samlCert: e.target.value })} placeholder={conn?.has_cert ? '•••••• (leave blank to keep the current certificate)' : '-----BEGIN CERTIFICATE-----\n…'} spellCheck={false} /></label>
            <div className="panel" style={{ padding: '8px 12px' }}>
              <p className="muted small" style={{ margin: 0 }}>Give your IdP these values:</p>
              <ul className="muted small" style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                <li>ACS / Reply URL: <code>{origin}/api/auth/sso/saml/acs</code></li>
                <li>SP Entity ID / Audience: <code>{origin}/api/auth/sso/saml/metadata</code></li>
                <li>Name ID format: EmailAddress · SP metadata: <code>{origin}/api/auth/sso/saml/metadata</code></li>
              </ul>
            </div>
          </>
        ) : (
          <>
            <label className="field">Issuer URL<input value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })} placeholder="https://login.microsoftonline.com/<tenant>/v2.0" /><span className="muted small">The OIDC issuer — we read {'{issuer}'}/.well-known/openid-configuration.</span></label>
            <label className="field">Client ID<input value={f.clientId} onChange={(e) => setF({ ...f, clientId: e.target.value })} /></label>
            <label className="field">Client secret<input type="password" value={f.clientSecret} onChange={(e) => setF({ ...f, clientSecret: e.target.value })} placeholder={conn?.has_secret ? '•••••• (leave blank to keep)' : ''} /></label>
            <p className="muted small">Redirect/callback URL for your provider: <code>{origin}/api/auth/sso/callback</code></p>
          </>
        )}
        <label className="field">Auto-provision domains<input value={f.allowedDomains} onChange={(e) => setF({ ...f, allowedDomains: e.target.value })} placeholder="acme.com, acme.in" /><span className="muted small">When auto-provision is on, a first-time user with a verified email on these domains gets an account automatically.</span></label>
        <label className="row small"><input type="checkbox" checked={f.autoProvision} onChange={(e) => setF({ ...f, autoProvision: e.target.checked })} /> Create accounts automatically on first sign-in</label>
        <label className="row small"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Enabled (show on the sign-in page)</label>
      </div>
    </Modal>
  );
}

type ScimCfg = { enabled: boolean; default_role_id: string | null; has_token: boolean };

/** SCIM 2.0 provisioning — an IdP can create/deactivate accounts automatically with one bearer token. */
function ScimProvisioning() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({ queryKey: ['scim-config'], queryFn: () => get<ScimCfg>('/api/v1/scim-config') });
  const { data: roles } = useQuery({ queryKey: ['admin-roles'], queryFn: () => get<{ items: Json[] }>('/api/admin/roles') });
  const [token, setToken] = useState<string | null>(null);
  const endpoint = `${window.location.origin}/scim/v2`;
  const save = async (body: { enabled?: boolean; defaultRoleId?: string | null }) => {
    try {
      await put('/api/v1/scim-config', body);
      qc.invalidateQueries({ queryKey: ['scim-config'] });
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <section className="panel">
      <div className="panel-head row between">
        <div>
          <h3>Automatic user provisioning (SCIM)</h3>
          <p className="muted small">Let your identity provider create, update and deactivate accounts automatically (Microsoft Entra, Okta, OneLogin or any SCIM 2.0 provider). Optional — you can always add people by hand.</p>
        </div>
      </div>
      <div className="panel-body stack">
        {!data ? (
          <Spinner />
        ) : (
          <>
            <label className="row" style={{ alignItems: 'flex-start' }}>
              <span className="switch" style={{ marginTop: 2 }}>
                <input type="checkbox" checked={data.enabled} aria-label="Enable SCIM provisioning" onChange={(e) => save({ enabled: e.target.checked })} />
                <span />
              </span>
              <span>
                <b>Accept provisioning from my identity provider</b>
                <div className="muted small">When on, your IdP can manage accounts through the SCIM endpoint below using the bearer token.</div>
              </span>
            </label>
            <label className="field" style={{ maxWidth: 420 }}>
              Role for new accounts
              <select value={data.default_role_id ?? ''} onChange={(e) => save({ defaultRoleId: e.target.value || null })}>
                <option value="">No role (add access later)</option>
                {roles?.items.map((r) => (
                  <option key={r.id} value={r.id}>{r.name}</option>
                ))}
              </select>
              <span className="muted small">Accounts the IdP creates start with this role.</span>
            </label>
            <label className="field">
              SCIM endpoint (give this to your IdP)
              <input readOnly value={endpoint} className="mono small" onFocus={(e) => e.target.select()} />
            </label>
            <div className="row" style={{ gap: 8, alignItems: 'center' }}>
              <button
                className="btn sm"
                onClick={async () => {
                  if (data.has_token && !window.confirm('Generate a new token? The current one stops working immediately.')) return;
                  try {
                    const r = await post<{ token: string }>('/api/v1/scim-config/token', {});
                    setToken(r.token);
                    qc.invalidateQueries({ queryKey: ['scim-config'] });
                  } catch (e) {
                    toast((e as Error).message, true);
                  }
                }}
              >
                {data.has_token ? 'Regenerate bearer token' : 'Generate bearer token'}
              </button>
              {data.has_token && <span className="chip good">Token set</span>}
            </div>
          </>
        )}
      </div>
      {token && (
        <Modal title="Copy your SCIM bearer token" onClose={() => setToken(null)} footer={<button className="btn primary" onClick={() => setToken(null)}>I have stored it</button>}>
          <div className="modal-body" style={{ display: 'block' }}>
            <p style={{ marginTop: 0 }}>This is the only time the token is shown. Paste it into your identity provider's SCIM / provisioning settings as the <b>Secret Token</b>.</p>
            <div className="row">
              <input readOnly value={token} className="mono small" onFocus={(e) => e.target.select()} aria-label="SCIM token" />
              <button className="btn" onClick={() => navigator.clipboard?.writeText(token)}>Copy</button>
            </div>
          </div>
        </Modal>
      )}
    </section>
  );
}

function NetworkPolicy({ policy, you }: { policy: { ipAllowlist: string[]; countries: string[] }; you: { ip: string | null; country: string | null } }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [ips, setIps] = useState(policy.ipAllowlist.join('\n'));
  const [countries, setCountries] = useState(policy.countries.join(', '));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await put('/api/admin/security', {
        ipAllowlist: ips.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean),
        countries: countries.split(/[\s,]+/).map((x) => x.trim().toUpperCase()).filter(Boolean),
      });
      toast('Network restrictions saved');
      qc.invalidateQueries({ queryKey: ['admin-security'] });
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const active = policy.ipAllowlist.length > 0 || policy.countries.length > 0;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Network restrictions</h2>
        <span className={`chip${active ? ' good' : ''}`}>{active ? 'On' : 'Off'}</span>
      </div>
      <div className="panel-body stack">
        <p className="muted small" style={{ margin: 0 }}>
          Limit sign-in, the app and API keys to your office networks or countries. Customer pages (quotes, delivery confirmations, ticket status, web forms) stay open. You are connecting from{' '}
          <b>{you.ip ?? 'an unknown address'}</b>
          {you.country ? ` (${you.country})` : ''} — a rule that would block you cannot be saved.
        </p>
        <label className="field">
          <span>Allowed IP addresses or ranges (one per line)</span>
          <textarea rows={4} value={ips} onChange={(e) => setIps(e.target.value)} placeholder={'203.0.113.0/24\n2001:db8::/32'} spellCheck={false} />
        </label>
        {you.ip && !ips.includes(you.ip) && (
          <div>
            <button type="button" className="link" onClick={() => setIps((v) => (v.trim() ? `${v.trim()}\n${you.ip}` : you.ip!))}>
              Add my current address ({you.ip})
            </button>
          </div>
        )}
        <label className="field">
          <span>Allowed countries (two-letter codes, e.g. IN, AE)</span>
          <input value={countries} onChange={(e) => setCountries(e.target.value)} placeholder="Leave empty to allow any country" />
        </label>
        <div>
          <button className="btn primary" disabled={busy} onClick={save}>
            {busy ? 'Saving…' : 'Save restrictions'}
          </button>
        </div>
      </div>
    </section>
  );
}

interface BackupItem {
  stamp: string;
  status: 'running' | 'complete' | 'failed';
  startedAt: string;
  finishedAt?: string;
  bytes: number;
  parts: number;
  tables: { name: string; rows: number }[];
  error?: string;
}

function Backups() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({
    queryKey: ['admin-backups'],
    queryFn: () => get<{ available: boolean; daily: boolean; nightly?: boolean; items: BackupItem[] }>('/api/admin/backups'),
    refetchInterval: poll((q) => (q.state.data?.items.some((b) => b.status === 'running') ? 3000 : false)),
  });
  const reload = () => qc.invalidateQueries({ queryKey: ['admin-backups'] });
  if (!data) return <Spinner />;
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Backups</h2>
        {data.available && (
          <button
            className="btn sm"
            onClick={async () => {
              try {
                await post('/api/admin/backups');
                toast('Backup started');
                reload();
              } catch (e) {
                toast((e as Error).message, true);
              }
            }}
          >
            Back up now
          </button>
        )}
      </div>
      <div className="panel-body stack">
        {!data.available ? (
          <p className="muted small" style={{ margin: 0 }}>
            Backups are stored in Cloudflare R2, which is not set up for this server yet.
          </p>
        ) : (
          <>
            <p className="muted small" style={{ margin: 0 }}>
              A backup holds every record, setting and log of this workspace as compressed JSON lines — passwords, sessions, API keys and connection secrets are never included. Uploaded files stay in storage and are referenced by id. The newest 7 are kept.
            </p>
            <label className="row" style={{ alignItems: 'flex-start' }}>
              <span className="switch" style={{ marginTop: 2 }}>
                <input
                  type="checkbox"
                  checked={data.daily}
                  aria-label="Daily automatic backup"
                  onChange={async (e) => {
                    try {
                      await put('/api/admin/backups/settings', { daily: e.target.checked });
                      reload();
                    } catch (err) {
                      toast((err as Error).message, true);
                    }
                  }}
                />
                <span />
              </span>
              <span>
                <b>Back up automatically every night</b>
                {!data.nightly && (
                  <span className="muted small" style={{ display: 'block' }}>
                    Nightly backups are switched off on this server for now; use "Back up now" when you need one.
                  </span>
                )}
              </span>
            </label>
            {data.items.length ? (
              <table className="data">
                <thead>
                  <tr>
                    <th>Started</th>
                    <th>Status</th>
                    <th className="num">Records</th>
                    <th className="num">Size</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((b) => (
                    <tr key={b.stamp}>
                      <td>{relative(b.startedAt)}</td>
                      <td>
                        <span className={`chip${b.status === 'complete' ? ' good' : b.status === 'failed' ? ' bad' : ' info'}`} title={b.error}>
                          {b.status === 'running' ? 'Running…' : b.status === 'complete' ? 'Ready' : 'Failed'}
                        </span>
                      </td>
                      <td className="num">{number(b.tables.reduce((n, t) => n + t.rows, 0))}</td>
                      <td className="num">{(b.bytes / 1024).toFixed(b.bytes > 1024 * 1024 ? 0 : 1)} KB</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {b.status === 'complete' && (
                          <button
                            className="link"
                            onClick={() => download(`/api/admin/backups/${b.stamp}/download`, `synapse-backup-${b.stamp}.ndjson.gz`).catch((e) => toast((e as Error).message, true))}
                          >
                            Download
                          </button>
                        )}
                        <button
                          className="link danger"
                          onClick={async () => {
                            await del(`/api/admin/backups/${b.stamp}`).catch((e) => toast((e as Error).message, true));
                            reload();
                          }}
                        >
                          Delete
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="muted small">No backups yet.</p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

// ------------------------------------------------------------------------------------- teams
export function TeamsTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({ queryKey: ['admin-teams'], queryFn: () => get<{ items: Json[] }>('/api/admin/teams') });
  const { data: users } = useUsers();
  const [editing, setEditing] = useState<Json | null>(null);
  const save = async () => {
    const body = { name: editing!.name, description: editing!.description || null, leadId: editing!.lead_id || null, memberIds: editing!.member_ids };
    try {
      if (editing!.id) await put(`/api/admin/teams/${editing!.id}`, body);
      else await post('/api/admin/teams', body);
      toast('Team saved');
      qc.invalidateQueries({ queryKey: ['admin-teams'] });
      setEditing(null);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <div className="stack">
      <div className="spread">
        <p className="muted small" style={{ margin: 0 }}>
          Teams group people by branch, territory or product line. A team lead with “team” access sees every member’s records. Teams can also receive sharing rules.
        </p>
        <button className="btn primary" onClick={() => setEditing({ name: '', description: '', lead_id: '', member_ids: [] })}>
          New team
        </button>
      </div>
      {!data ? (
        <Spinner />
      ) : !data.items.length ? (
        <Empty title="No teams yet">For example: “Pune branch”, “Enterprise”, “Inside sales”.</Empty>
      ) : (
        <table className="data">
          <tbody>
            {data.items.map((t) => (
              <tr key={t.id}>
                <td>
                  <b>{t.name}</b>
                  {t.description && <div className="muted small">{t.description}</div>}
                </td>
                <td>{t.lead_name ? `Lead: ${t.lead_name}` : <span className="muted">No lead</span>}</td>
                <td className="small">{t.member_ids.map((id: string) => users?.items.find((u) => u.id === id)?.full_name).filter(Boolean).join(', ') || <span className="muted">No members</span>}</td>
                <td className="row" style={{ justifyContent: 'flex-end' }}>
                  <button className="btn sm" onClick={() => setEditing({ ...t })}>
                    Edit
                  </button>
                  <button
                    className="btn sm danger"
                    onClick={async () => {
                      if (!window.confirm(`Delete the team “${t.name}”? Sharing rules for it are removed too.`)) return;
                      await del(`/api/admin/teams/${t.id}`).catch((e) => toast((e as Error).message, true));
                      qc.invalidateQueries({ queryKey: ['admin-teams'] });
                    }}
                  >
                    Delete
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editing && (
        <Modal title={editing.id ? 'Edit team' : 'New team'} onClose={() => setEditing(null)} footer={<button className="btn primary" disabled={!editing.name.trim()} onClick={save}>Save team</button>}>
          <div className="modal-body">
            <label className="field">
              Name
              <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} autoFocus maxLength={80} />
            </label>
            <label className="field">
              Team lead
              <select value={editing.lead_id ?? ''} onChange={(e) => setEditing({ ...editing, lead_id: e.target.value })}>
                <option value="">—</option>
                {users?.items.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field wide">
              Description
              <input value={editing.description ?? ''} onChange={(e) => setEditing({ ...editing, description: e.target.value })} />
            </label>
            <div className="field wide">
              <span>Members</span>
              <div className="col-picks" style={{ maxHeight: 260 }}>
                {users?.items.map((u) => (
                  <label key={u.id} className="row small">
                    <input type="checkbox" checked={editing.member_ids.includes(u.id)} onChange={(e) => setEditing({ ...editing, member_ids: e.target.checked ? [...editing.member_ids, u.id] : editing.member_ids.filter((x: string) => x !== u.id) })} />
                    {u.full_name}
                  </label>
                ))}
              </div>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------- sharing rules
export function SharingRulesTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data: meta } = useMeta();
  const { data } = useQuery({ queryKey: ['admin-sharing'], queryFn: () => get<{ items: Json[] }>('/api/admin/sharing-rules') });
  const { data: teams } = useQuery({ queryKey: ['admin-teams'], queryFn: () => get<{ items: Json[] }>('/api/admin/teams') });
  const { data: roles } = useQuery({ queryKey: ['admin-roles'], queryFn: () => get<{ items: Json[] }>('/api/admin/roles') });
  const [editing, setEditing] = useState<Json | null>(null);
  const [filtering, setFiltering] = useState(false);
  const obj = meta?.objects.find((o) => o.key === editing?.object_key);

  const save = async () => {
    const e = editing!;
    const body = { objectKey: e.object_key, name: e.name, criteria: e.criteria, teamId: e.target === 'team' ? e.team_id : null, roleKey: e.target === 'role' ? e.role_key : null, access: e.access, isActive: e.is_active };
    try {
      if (e.id) await put(`/api/admin/sharing-rules/${e.id}`, body);
      else await post('/api/admin/sharing-rules', body);
      toast('Sharing rule saved');
      qc.invalidateQueries({ queryKey: ['admin-sharing'] });
      setEditing(null);
    } catch (err) {
      toast((err as Error).message, true);
    }
  };

  return (
    <div className="stack">
      <div className="spread">
        <p className="muted small" style={{ margin: 0 }}>
          Roles with “own” or “team” access see only their records. Sharing rules open up records that match conditions to a team or role — for example, all referral leads to the Referral desk.
        </p>
        <button className="btn primary" onClick={() => setEditing({ object_key: 'lead', name: '', criteria: [], target: 'team', team_id: teams?.items[0]?.id ?? '', role_key: 'sales_rep', access: 'read', is_active: true })}>
          New rule
        </button>
      </div>
      {!data ? (
        <Spinner />
      ) : !data.items.length ? (
        <Empty title="No sharing rules">Everyone sees exactly what their role allows.</Empty>
      ) : (
        <table className="data">
          <thead>
            <tr>
              <th>Rule</th>
              <th>Records</th>
              <th>Shared with</th>
              <th>Access</th>
              <th>Active</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.items.map((r) => {
              const o = meta?.objects.find((x) => x.key === r.object_key);
              return (
                <tr key={r.id}>
                  <td>
                    <b>{r.name}</b>
                  </td>
                  <td className="small">
                    {o?.plural ?? r.object_key}
                    {r.criteria.length ? ` where ${o ? r.criteria.map((c: Filter) => describeFilter(o, c)).join(' and ') : '…'}` : ' (all)'}
                  </td>
                  <td>{r.team_name ? `Team: ${r.team_name}` : `Role: ${roles?.items.find((x) => x.key === r.role_key)?.name ?? r.role_key}`}</td>
                  <td>{r.access === 'edit' ? 'Read & edit' : 'Read only'}</td>
                  <td>{r.is_active ? 'Yes' : 'No'}</td>
                  <td className="row" style={{ justifyContent: 'flex-end' }}>
                    <button className="btn sm" onClick={() => setEditing({ ...r, target: r.team_id ? 'team' : 'role' })}>
                      Edit
                    </button>
                    <button
                      className="btn sm danger"
                      onClick={async () => {
                        if (!window.confirm(`Delete “${r.name}”?`)) return;
                        await del(`/api/admin/sharing-rules/${r.id}`);
                        qc.invalidateQueries({ queryKey: ['admin-sharing'] });
                      }}
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {editing && obj && !filtering && (
        <Modal title={editing.id ? 'Edit sharing rule' : 'New sharing rule'} wide onClose={() => setEditing(null)} footer={<button className="btn primary" disabled={!editing.name.trim() || (editing.target === 'team' && !editing.team_id)} onClick={save}>Save rule</button>}>
          <div className="modal-body">
            <label className="field wide">
              Name
              <input value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Referral leads to the Referral desk" autoFocus />
            </label>
            <label className="field">
              Records
              <select value={editing.object_key} onChange={(e) => setEditing({ ...editing, object_key: e.target.value, criteria: [] })}>
                {meta?.objects.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.plural}
                  </option>
                ))}
              </select>
            </label>
            <div className="field">
              <span>Matching</span>
              <div className="row" style={{ flexWrap: 'wrap', gap: 4 }}>
                {editing.criteria.length ? editing.criteria.map((c: Filter, i: number) => <span key={i} className="chip filter-chip">{describeFilter(obj, c)}</span>) : <span className="muted small">All {obj.plural.toLowerCase()}</span>}
                <button className="link" onClick={() => setFiltering(true)}>
                  {editing.criteria.length ? 'Edit' : 'Add conditions'}
                </button>
              </div>
            </div>
            <label className="field">
              Share with
              <select value={editing.target} onChange={(e) => setEditing({ ...editing, target: e.target.value })}>
                <option value="team">A team</option>
                <option value="role">Everyone with a role</option>
              </select>
            </label>
            {editing.target === 'team' ? (
              <label className="field">
                Team
                <select value={editing.team_id ?? ''} onChange={(e) => setEditing({ ...editing, team_id: e.target.value })}>
                  <option value="">Choose…</option>
                  {teams?.items.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <label className="field">
                Role
                <select value={editing.role_key ?? ''} onChange={(e) => setEditing({ ...editing, role_key: e.target.value })}>
                  {roles?.items.map((r) => (
                    <option key={r.key} value={r.key}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className="field">
              Access
              <select value={editing.access} onChange={(e) => setEditing({ ...editing, access: e.target.value })}>
                <option value="read">Read only</option>
                <option value="edit">Read and edit</option>
              </select>
            </label>
            <label className="row" style={{ alignSelf: 'end', height: 34 }}>
              <input type="checkbox" checked={editing.is_active} onChange={(e) => setEditing({ ...editing, is_active: e.target.checked })} /> Active
            </label>
          </div>
        </Modal>
      )}
      {editing && obj && filtering && (
        <FilterBuilder
          obj={obj}
          value={editing.criteria}
          onClose={() => setFiltering(false)}
          onChange={(criteria) => {
            setEditing({ ...editing, criteria });
            setFiltering(false);
          }}
        />
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------- API keys
export function ApiKeysTab() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({ queryKey: ['admin-api-keys'], queryFn: () => get<{ items: Json[] }>('/api/admin/api-keys') });
  const { data: users } = useUsers();
  const { me } = useAuth();
  const [creating, setCreating] = useState<{ name: string; userId: string; write: boolean; expires: string; rate: string } | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const origin = window.location.origin;
  return (
    <div className="stack">
      <Guide id="api_keys" />
      <Guide id="coding_agent_claude" label="Use a key with Claude Code / Codex (MCP)" />
      <div className="spread">
        <p className="muted small" style={{ margin: 0 }}>
          Keys let other systems (your website, Zapier, Make, n8n, a data warehouse) use the <code>/api/v1</code> API as a chosen person, with that person’s access. Read keys can only read. See <a href="/developers">Developers</a> for the API reference and webhooks.
        </p>
        <button className="btn primary" onClick={() => setCreating({ name: '', userId: me?.user.id ?? '', write: false, expires: '365', rate: '600' })}>
          New API key
        </button>
      </div>
      {!data ? (
        <Spinner />
      ) : !data.items.length ? (
        <Empty title="No API keys yet" />
      ) : (
        <table className="data">
          <thead>
            <tr>
              <th>Key</th>
              <th>Acts as</th>
              <th>Access</th>
              <th>Last used</th>
              <th>Expires</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.items.map((k) => (
              <tr key={k.id} className={k.revoked_at ? 'muted-row' : undefined}>
                <td>
                  <b>{k.name}</b>
                  <div className="mono small muted">{k.prefix}</div>
                </td>
                <td>{k.user_name}</td>
                <td>
                  {k.scopes.includes('write') ? 'Read & write' : 'Read only'}
                  <div className="muted small">{k.rate_limit_per_min ?? 600}/min</div>
                </td>
                <td className="small">{k.last_used_at ? `${relative(k.last_used_at)} · ${number(k.use_count)} calls` : 'Never'}</td>
                <td className="small">{k.revoked_at ? <span className="chip bad">Revoked</span> : k.expires_at ? date(k.expires_at) : 'Never'}</td>
                <td>
                  {!k.revoked_at && (
                    <button
                      className="btn sm danger"
                      onClick={async () => {
                        if (!window.confirm(`Revoke “${k.name}”? Anything using it stops working immediately.`)) return;
                        await del(`/api/admin/api-keys/${k.id}`);
                        qc.invalidateQueries({ queryKey: ['admin-api-keys'] });
                      }}
                    >
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <details className="panel" style={{ padding: '10px 14px' }}>
        <summary>
          <b>How to call the API</b>
        </summary>
        <pre className="code-block">{`curl ${origin}/api/v1/records/lead?limit=10 \\
  -H "Authorization: Bearer syn_${me?.tenant.slug ?? 'workspace'}_…"

curl -X POST ${origin}/api/v1/records/lead \\
  -H "Authorization: Bearer syn_${me?.tenant.slug ?? 'workspace'}_…" \\
  -H "Content-Type: application/json" \\
  -d '{"first_name":"Asha","last_name":"Rao","email":"asha@example.in","source":"website"}'`}</pre>
        <p className="muted small">Endpoints: /records/:object (list, filters, create), /records/:object/:id (get, patch, delete), /records/:object/:id/timeline, /tasks, /reports/:id/run, /export/:object. Errors come back as JSON with a code and message.</p>
      </details>
      {creating && (
        <Modal
          title="New API key"
          onClose={() => setCreating(null)}
          footer={
            <button
              className="btn primary"
              disabled={!creating.name.trim()}
              onClick={async () => {
                try {
                  const r = await post<{ key: string }>('/api/admin/api-keys', { name: creating.name.trim(), userId: creating.userId, scopes: creating.write ? ['read', 'write'] : ['read'], expiresInDays: creating.expires ? Number(creating.expires) : null, rateLimitPerMin: Number(creating.rate) || 600 });
                  setCreating(null);
                  setShown(r.key);
                  qc.invalidateQueries({ queryKey: ['admin-api-keys'] });
                } catch (e) {
                  toast((e as Error).message, true);
                }
              }}
            >
              Create key
            </button>
          }
        >
          <div className="modal-body">
            <label className="field wide">
              Name
              <input value={creating.name} onChange={(e) => setCreating({ ...creating, name: e.target.value })} placeholder="e.g. Website lead sync" autoFocus />
            </label>
            <label className="field">
              Acts as
              <select value={creating.userId} onChange={(e) => setCreating({ ...creating, userId: e.target.value })}>
                {users?.items.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.full_name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              Expires
              <select value={creating.expires} onChange={(e) => setCreating({ ...creating, expires: e.target.value })}>
                <option value="30">In 30 days</option>
                <option value="90">In 90 days</option>
                <option value="365">In 1 year</option>
                <option value="">Never</option>
              </select>
            </label>
            <label className="field">
              Requests per minute
              <select value={creating.rate} onChange={(e) => setCreating({ ...creating, rate: e.target.value })}>
                {['60', '300', '600', '1200', '3000'].map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </label>
            <label className="row wide">
              <input type="checkbox" checked={creating.write} onChange={(e) => setCreating({ ...creating, write: e.target.checked })} /> Allow creating, changing and deleting records
            </label>
          </div>
        </Modal>
      )}
      {shown && (
        <Modal title="Copy your API key" onClose={() => setShown(null)} footer={<button className="btn primary" onClick={() => setShown(null)}>I have stored it</button>}>
          <div className="modal-body" style={{ display: 'block' }}>
            <p style={{ marginTop: 0 }}>
              This is the only time the full key is shown. Store it in your integration’s secret settings — never in a web page or a shared document.
            </p>
            <div className="row">
              <input readOnly value={shown} className="mono small" onFocus={(e) => e.target.select()} aria-label="API key" />
              <button className="btn" onClick={() => navigator.clipboard?.writeText(shown)}>
                Copy
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
}

// ------------------------------------------------------------------------------------- usage
export function UsageTab() {
  const { data: meta } = useMeta();
  const { data } = useQuery({ queryKey: ['admin-usage'], queryFn: () => get<Json>('/api/admin/usage') });
  if (!data) return <Spinner />;
  const label = (k: string) => meta?.objects.find((o) => o.key === k)?.plural ?? k;
  return (
    <div className="stack">
      <div className="kpis">
        {([
          ['Active people', data.users.active, `${data.users.invited} invited · ${data.users.disabled} disabled`, '/settings#users'],
          ['Records', data.totalRecords, `${number(data.activities)} timeline entries`, ''],
          ['Automation runs', data.automationsThisMonth, 'this month', '/settings#audit'],
          ['AI requests', data.aiThisMonth.reduce((a: number, x: Json) => a + x.calls, 0), 'this month', '/settings#ai'],
          ['API keys', data.apiKeys.active, `${number(data.apiKeys.calls)} calls`, '/settings#apikeys'],
        ] as [string, number, string, string][]).map(([l, v, sub, to]) =>
          to ? (
            <Link key={l} className="panel kpi kpi-link" to={to} title="Open details">
              <div className="l">{l}</div>
              <div className="v">{number(v)}</div>
              <div className="muted small">{sub}</div>
            </Link>
          ) : (
            <div key={l} className="panel kpi">
              <div className="l">{l}</div>
              <div className="v">{number(v)}</div>
              <div className="muted small">{sub}</div>
            </div>
          ),
        )}
      </div>
      <div className="two-col">
        <section className="panel">
          <div className="panel-head">
            <h2>Records by object</h2>
          </div>
          <table className="data">
            <tbody>
              {Object.entries(data.records as Record<string, number>)
                .sort((a, b) => b[1] - a[1])
                .map(([k, n]) => (
                  <tr key={k}>
                    <td>
                      <Link to={`/o/${k}`}>{label(k)}</Link>
                    </td>
                    <td className="num">{number(n)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </section>
        <section className="panel">
          <div className="panel-head">
            <h2>This month</h2>
          </div>
          <table className="data">
            <tbody>
              {data.aiThisMonth.map((a: Json) => (
                <tr key={a.provider}>
                  <td>AI · {a.provider}</td>
                  <td className="num">
                    {number(a.calls)} requests · {number(a.tokens)} tokens
                  </td>
                </tr>
              ))}
              {data.messagesThisMonth.map((m: Json) => (
                <tr key={m.channel + m.direction}>
                  <td>
                    {m.channel} {m.direction === 'out' ? 'sent' : 'received'}
                  </td>
                  <td className="num">{number(m.count)}</td>
                </tr>
              ))}
              <tr>
                <td>Open tasks</td>
                <td className="num">{number(data.tasksOpen)}</td>
              </tr>
              <tr>
                <td>Knowledge-base documents</td>
                <td className="num">{number(data.kbDocuments)}</td>
              </tr>
              <tr>
                <td>Custom-field data</td>
                <td className="num">{(data.storageBytes / 1024 / 1024).toFixed(2)} MB</td>
              </tr>
            </tbody>
          </table>
        </section>
      </div>
      <p className="muted small">
        SanchalanOS runs on free tiers (Cloudflare Workers, Neon Postgres 0.5 GB, Workers AI). Usage here helps you see when a workspace is getting close to those limits.
      </p>
    </div>
  );
}
