import { useQuery, useQueryClient } from '@tanstack/react-query';
import qrcode from 'qrcode-generator';
import { useMemo, useState } from 'react';
import { MailboxPanel } from '../components/MailboxPanel';
import { MeetingAppsPanel } from '../components/MeetingApps';
import { PushDevices } from '../components/PushDevices';
import { WorkAlertPrefs } from '../components/projects/WorkPlus';
import { Modal, Spinner, useToast } from '../components/ui';
import { ApiError, del, get, post, put } from '../lib/api';
import { useAuth } from '../lib/auth';
import { downloadText } from '../lib/csv';
import { initials, relative } from '../lib/format';
import { GuidesDirectory } from '../components/admin/ConnectionKeys';

function Qr({ text }: { text: string }) {
  const svg = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }, [text]);
  // generated locally from the otpauth URI; never sent to a third-party QR service
  return <div className="qr" role="img" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  return (
    <div className="stack">
      <div className="notice">
        <div>
          <b>Save these recovery codes now.</b> Each works once if you lose your phone. They will not be shown again.
        </div>
      </div>
      <ol className="recovery">
        {codes.map((c) => (
          <li key={c} className="mono">
            {c}
          </li>
        ))}
      </ol>
      <div className="row">
        <button className="btn" onClick={() => downloadText('hrp-synapse-recovery-codes.txt', `SanchalanOS recovery codes\n\n${codes.join('\n')}\n`, 'text/plain')}>
          Download
        </button>
        <button className="btn" onClick={() => navigator.clipboard?.writeText(codes.join('\n'))}>
          Copy
        </button>
        <button className="btn primary" onClick={onDone}>
          I have saved them
        </button>
      </div>
    </div>
  );
}

const AUTH_APPS = [
  {
    name: 'Google Authenticator',
    android: 'https://play.google.com/store/apps/details?id=com.google.android.apps.authenticator2',
    ios: 'https://apps.apple.com/app/google-authenticator/id388497605',
  },
  {
    name: 'Microsoft Authenticator',
    android: 'https://play.google.com/store/apps/details?id=com.azure.authenticator',
    ios: 'https://apps.apple.com/app/microsoft-authenticator/id983156458',
  },
];

/** A short guide to installing an authenticator app on any phone. */
export function AuthenticatorGuide() {
  return (
    <div className="panel" style={{ padding: 14 }}>
      <b>Step 1 — Install a free authenticator app on your phone</b>
      <p className="muted small" style={{ margin: '4px 0 10px' }}>Pick one (if you don't already have one). Any TOTP app works — Authy and 1Password too.</p>
      <div className="stack" style={{ gap: 10 }}>
        {AUTH_APPS.map((a) => (
          <div key={a.name} className="spread" style={{ flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span>{a.name}</span>
            <span style={{ display: 'flex', gap: 6 }}>
              <a className="btn sm" href={a.android} target="_blank" rel="noreferrer">
                Android (Play Store)
              </a>
              <a className="btn sm" href={a.ios} target="_blank" rel="noreferrer">
                iPhone (App Store)
              </a>
            </span>
          </div>
        ))}
      </div>
      <p className="muted small" style={{ margin: '10px 0 0' }}>
        On another device (tablet, laptop)? Any authenticator or password manager that shows 6-digit codes will work. Once it's installed, continue below to scan the code.
      </p>
    </div>
  );
}

/** Two-factor setup: scan → confirm a code → save recovery codes. */
export function TwoFactorSetup({ onEnabled }: { onEnabled?: () => void }) {
  const { reload } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (codes) {
    return (
      <RecoveryCodes
        codes={codes}
        onDone={async () => {
          await reload();
          onEnabled?.();
        }}
      />
    );
  }
  if (!setup) {
    return (
      <div className="stack">
        <p style={{ margin: 0 }}>Two-factor sign-in adds a 6-digit code from an app on your phone on top of your password, so your account is safe even if your password leaks.</p>
        <AuthenticatorGuide />
        {err && <div className="field-error">{err}</div>}
        <div>
          <button
            className="btn primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                setSetup(await post<{ secret: string; uri: string }>('/api/auth/mfa/setup'));
              } catch (e) {
                setErr((e as Error).message);
              } finally {
                setBusy(false);
              }
            }}
          >
            I've installed an app — continue
          </button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="mfa-setup"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        try {
          const r = await post<{ recoveryCodes: string[] }>('/api/auth/mfa/enable', { code: code.replace(/\s/g, '') });
          setCodes(r.recoveryCodes);
        } catch (e2) {
          setErr(e2 instanceof ApiError ? e2.message : 'Could not turn it on');
        } finally {
          setBusy(false);
        }
      }}
    >
      <Qr text={setup.uri} />
      <div className="stack">
        <ol className="steps">
          <li>Open your authenticator app and add an account.</li>
          <li>Scan the QR code — or type this key: <code className="mono">{setup.secret.match(/.{1,4}/g)?.join(' ')}</code></li>
          <li>Enter the 6-digit code it shows.</li>
        </ol>
        <label className="field">
          Code from the app
          <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={7} className="mono otp-input" placeholder="123 456" required autoFocus />
        </label>
        {err && <div className="field-error">{err}</div>}
        <div>
          <button className="btn primary" disabled={busy}>
            {busy ? 'Checking…' : 'Turn on'}
          </button>
        </div>
      </div>
    </form>
  );
}

// shrink an image to a small square data URL, so avatars stay tiny
async function downscale(file: File, size: number): Promise<string> {
  const img = await new Promise<HTMLImageElement>((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = () => rej(new Error('That image could not be read'));
    i.src = URL.createObjectURL(file);
  });
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const s = Math.min(img.width, img.height);
  ctx?.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
  URL.revokeObjectURL(img.src);
  return canvas.toDataURL('image/jpeg', 0.85);
}

function AvatarSection() {
  const { me, reload } = useAuth();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const pick = async (file: File | undefined) => {
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      toast('Please choose an image file', true);
      return;
    }
    setBusy(true);
    try {
      await post('/api/v1/account/avatar', { dataUrl: await downscale(file, 256) });
      await reload();
      toast('Profile photo updated');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not upload the photo', true);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await del('/api/v1/account/avatar');
      await reload();
      toast('Photo removed');
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not remove the photo', true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel">
      <h2>Profile photo</h2>
      <div className="row" style={{ gap: 16, alignItems: 'center', marginTop: 8 }}>
        <span className="avatar avatar-lg" style={me?.user.avatarUrl ? { backgroundImage: `url(${me.user.avatarUrl})`, backgroundSize: 'cover', color: 'transparent' } : undefined}>
          {initials(me?.user.fullName ?? '')}
        </span>
        <div className="row" style={{ gap: 8 }}>
          <label className={`btn sm${busy ? ' disabled' : ''}`} style={{ cursor: busy ? 'default' : 'pointer' }}>
            {busy ? 'Uploading…' : me?.user.avatarUrl ? 'Change photo' : 'Upload photo'}
            <input type="file" accept="image/*" hidden disabled={busy} onChange={(e) => pick(e.target.files?.[0])} />
          </label>
          {me?.user.avatarUrl && (
            <button className="btn sm ghost" disabled={busy} onClick={remove}>
              Remove
            </button>
          )}
        </div>
      </div>
      <p className="muted small" style={{ margin: '8px 0 0' }}>Shown in the sidebar and across the workspace. JPG or PNG — it's cropped to a small square automatically.</p>
    </section>
  );
}

export function AccountPage() {
  const { me, reload } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const sessions = useQuery({ queryKey: ['my-sessions'], queryFn: () => get<{ items: { family_id: string; created_at: string; last_seen: string; user_agent: string | null; ip: string | null; current: boolean }[] }>('/api/auth/sessions') });
  const trusted = useQuery({ queryKey: ['trusted-devices'], queryFn: () => get<{ items: { id: string; user_agent: string | null; ip: string | null; created_at: string; last_used_at: string | null; expires_at: string }[] }>('/api/auth/trusted-devices') });
  // external finance people (CA / accountant) don't run calls, mailboxes or AI suggestions here
  const professional = !!me?.user.professional;
  const [pw, setPw] = useState({ current: '', next: '' });
  const [dialog, setDialog] = useState<null | 'disable' | 'codes'>(null);
  const [newCodes, setNewCodes] = useState<string[] | null>(null);
  const mfaOn = !!me?.security?.mfaEnabled;

  const device = (ua: string | null) => {
    if (!ua) return 'Unknown device';
    const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
    const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
    return `${browser}${os ? ` on ${os}` : ''}`;
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>My account</h1>
          <p>
            {me?.user.fullName} · {me?.user.email} · {me?.tenant.name}
          </p>
        </div>
      </div>
      <div className="account-grid">
        <AvatarSection />
        {!professional && <MailboxPanel />}
        {!professional && <MeetingAppsPanel />}
        {!professional && (
          <section className="panel">
            <details>
              <summary className="panel-head" style={{ cursor: 'pointer' }}>
                <h2 style={{ display: 'inline' }}>Setup guides</h2> <span className="muted small">— how to connect WhatsApp, mailboxes, meeting apps, Claude Code / Codex and everything else</span>
              </summary>
              <div className="panel-body">
                <GuidesDirectory />
              </div>
            </details>
          </section>
        )}
        <WorkAlertPrefs />
        {!professional && <AssistPrefsPanel />}
        <PushDevices />
        <section className="panel">
          <div className="panel-head">
            <h2>Two-factor sign-in</h2>
            {mfaOn ? <span className="chip good">On</span> : <span className="chip">Off</span>}
          </div>
          <div className="panel-body stack">
            {mfaOn ? (
              <>
                <p style={{ margin: 0 }}>Signing in needs your password and a code from your authenticator app.</p>
                <div className="row">
                  <button className="btn" onClick={() => setDialog('codes')}>
                    New recovery codes
                  </button>
                  {!me?.security?.mfaRequired && (
                    <button className="btn danger" onClick={() => setDialog('disable')}>
                      Turn off
                    </button>
                  )}
                </div>
                {me?.security?.mfaRequired && <p className="muted small" style={{ margin: 0 }}>Your workspace requires two-factor sign-in.</p>}
                {(trusted.data?.items.length ?? 0) > 0 && (
                  <div className="stack" style={{ gap: 4, marginTop: 6 }}>
                    <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
                      <span className="small muted">Devices that skip the code for 12 hours</span>
                      <button className="link" style={{ padding: 0 }} onClick={async () => { try { await post('/api/auth/trusted-devices/forget', { all: true }); toast('All remembered devices forgotten'); qc.invalidateQueries({ queryKey: ['trusted-devices'] }); } catch (e) { toast((e as Error).message, true); } }}>Forget all</button>
                    </div>
                    {trusted.data!.items.map((t) => (
                      <div key={t.id} className="row small" style={{ justifyContent: 'space-between', gap: 8 }}>
                        <span className="muted">{(t.user_agent ?? 'device').slice(0, 60)} · {t.ip ?? 'unknown IP'} · since {relative(t.created_at)}</span>
                        <button className="link" style={{ padding: 0 }} onClick={async () => { try { await post('/api/auth/trusted-devices/forget', { id: t.id }); qc.invalidateQueries({ queryKey: ['trusted-devices'] }); } catch (e) { toast((e as Error).message, true); } }}>Forget</button>
                      </div>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <TwoFactorSetup onEnabled={() => toast('Two-factor sign-in is on')} />
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>Password</h2>
          </div>
          <form
            className="panel-body stack"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await post('/api/auth/change-password', { currentPassword: pw.current, newPassword: pw.next });
                setPw({ current: '', next: '' });
                toast('Password changed — other devices were signed out');
                qc.invalidateQueries({ queryKey: ['my-sessions'] });
              } catch (e2) {
                toast((e2 as Error).message, true);
              }
            }}
          >
            <label className="field">
              Current password
              <input type="password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} required autoComplete="current-password" />
            </label>
            <label className="field">
              New password
              <input type="password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} required minLength={10} autoComplete="new-password" />
            </label>
            <div>
              <button className="btn primary">Change password</button>
            </div>
          </form>
        </section>

        <section className="panel wide-panel">
          <div className="panel-head">
            <h2>Where you are signed in</h2>
            <button
              className="btn sm"
              onClick={async () => {
                await post('/api/auth/sessions/revoke', { others: true });
                toast('Signed out of all other devices');
                qc.invalidateQueries({ queryKey: ['my-sessions'] });
              }}
            >
              Sign out everywhere else
            </button>
          </div>
          {!sessions.data ? (
            <div className="panel-body">
              <Spinner />
            </div>
          ) : (
            <table className="data">
              <tbody>
                {sessions.data.items.map((s) => (
                  <tr key={s.family_id}>
                    <td>
                      <b>{device(s.user_agent)}</b>
                      {s.current && <span className="chip good" style={{ marginLeft: 8 }}>This device</span>}
                      <div className="muted small">
                        {s.ip ?? 'unknown IP'} · signed in {relative(s.created_at)} · active {relative(s.last_seen)}
                      </div>
                    </td>
                    <td style={{ width: 120, textAlign: 'right' }}>
                      {!s.current && (
                        <button
                          className="btn sm"
                          onClick={async () => {
                            await post('/api/auth/sessions/revoke', { familyId: s.family_id });
                            qc.invalidateQueries({ queryKey: ['my-sessions'] });
                          }}
                        >
                          Sign out
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </section>
      </div>

      {dialog === 'disable' && (
        <CodePrompt
          title="Turn off two-factor sign-in"
          withPassword
          action="Turn off"
          onClose={() => setDialog(null)}
          onSubmit={async (password, code) => {
            await post('/api/auth/mfa/disable', { password, ...(code.includes('-') ? { recoveryCode: code } : { code }) });
            await reload();
            toast('Two-factor sign-in is off');
            setDialog(null);
          }}
        />
      )}
      {dialog === 'codes' && !newCodes && (
        <CodePrompt
          title="New recovery codes"
          action="Create new codes"
          onClose={() => setDialog(null)}
          onSubmit={async (_pw, code) => {
            const r = await post<{ recoveryCodes: string[] }>('/api/auth/mfa/recovery-codes', { code });
            setNewCodes(r.recoveryCodes);
          }}
        />
      )}
      {newCodes && (
        <Modal title="Your new recovery codes" onClose={() => { setNewCodes(null); setDialog(null); }}>
          <div className="modal-body" style={{ display: 'block' }}>
            <RecoveryCodes codes={newCodes} onDone={() => { setNewCodes(null); setDialog(null); }} />
          </div>
        </Modal>
      )}
    </>
  );
}

function CodePrompt({ title, action, withPassword, onSubmit, onClose }: { title: string; action: string; withPassword?: boolean; onSubmit: (password: string, code: string) => Promise<void>; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <button
          className="btn primary"
          onClick={async () => {
            setErr(null);
            try {
              await onSubmit(password, code.trim());
            } catch (e) {
              setErr((e as Error).message);
            }
          }}
        >
          {action}
        </button>
      }
    >
      <div className="modal-body">
        {withPassword && (
          <label className="field wide">
            Password
            <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
          </label>
        )}
        <label className="field wide">
          Code from your app (or a recovery code)
          <input value={code} onChange={(e) => setCode(e.target.value)} className="mono" autoComplete="one-time-code" />
        </label>
        {err && <div className="field-error wide">{err}</div>}
      </div>
    </Modal>
  );
}

/** Full-screen gate when the workspace requires two-factor and this person has not set it up. */
export function MfaRequiredGate() {
  const { logout, me } = useAuth();
  return (
    <div className="gate">
      <section className="panel" style={{ maxWidth: 640, width: '100%' }}>
        <div className="panel-head">
          <h2>Set up two-factor sign-in</h2>
          <button className="btn ghost sm" onClick={() => logout()}>
            Sign out
          </button>
        </div>
        <div className="panel-body stack">
          <p style={{ margin: 0 }}>
            <b>{me?.tenant.name}</b> requires two-factor sign-in for everyone. It takes about a minute.
          </p>
          <TwoFactorSetup />
        </div>
      </section>
    </div>
  );
}

/** Optional, skippable 2FA offer — shown when the workspace doesn't require it, so people can turn it
 *  on (with a full guide) or skip and continue. */
export function MfaOfferGate({ onDone }: { onDone: () => void }) {
  const { logout, me } = useAuth();
  return (
    <div className="gate">
      <section className="panel" style={{ maxWidth: 640, width: '100%' }}>
        <div className="panel-head">
          <h2>Protect your account with two-factor sign-in?</h2>
          <button className="btn ghost sm" onClick={() => logout()}>
            Sign out
          </button>
        </div>
        <div className="panel-body stack">
          <p style={{ margin: 0 }}>
            Recommended, not required. It keeps your <b>{me?.tenant.name}</b> account safe even if your password is ever stolen. Set it up now, or skip and turn it on any time from your account settings.
          </p>
          <TwoFactorSetup onEnabled={onDone} />
          <div>
            <button className="btn" onClick={onDone}>
              Skip for now
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

/** Turn the learning-based suggestions on or off for yourself. */
function AssistPrefsPanel() {
  const qc = useQueryClient();
  const toast = useToast();
  const { data } = useQuery({ queryKey: ['assist-prefs'], queryFn: () => get<{ enabled: boolean }>('/api/v1/assist/prefs') });
  const enabled = data?.enabled ?? true;
  const toggle = async () => {
    try {
      await put('/api/v1/assist/prefs', { enabled: !enabled });
      qc.setQueryData(['assist-prefs'], { enabled: !enabled });
      qc.invalidateQueries({ queryKey: ['assist'] });
      toast(enabled ? 'Suggestions turned off' : 'Suggestions turned on');
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Smart suggestions</h2>
        {enabled ? <span className="chip good">On</span> : <span className="chip">Off</span>}
      </div>
      <div className="panel-body stack">
        <p className="muted small" style={{ margin: 0 }}>
          As you work, SanchalanOS learns the values and follow-ups you usually choose and offers them as optional suggestions when you create or open records. It uses your own activity across the workspace; it never fills anything in without you.
        </p>
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={enabled} onChange={toggle} /> Show suggestions for me
        </label>
      </div>
    </section>
  );
}
