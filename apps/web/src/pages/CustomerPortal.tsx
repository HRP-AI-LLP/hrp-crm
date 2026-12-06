/**
 * Customer self-service portal (external customers), served at /customer-portal.
 *
 * Standalone from the staff app: its own token (kept in memory, persisted via the HttpOnly portal
 * refresh cookie at /api/portal), never the staff session. On load it tries /api/portal/refresh; if
 * that fails the visitor sees the login form. ?token=… switches to the set-a-password flow.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import qrcode from 'qrcode-generator';

let portalToken: string | null = null;

async function pfetch<T>(path: string, init: { method?: string; body?: unknown } = {}, retry = true): Promise<T> {
  const headers: Record<string, string> = { 'x-requested-with': 'synapse' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (portalToken) headers.authorization = `Bearer ${portalToken}`;
  const res = await fetch(path, { method: init.method ?? 'GET', headers, credentials: 'same-origin', body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  if (res.status === 401 && retry && path !== '/api/portal/refresh') {
    const ok = await refreshPortal();
    if (ok) return pfetch<T>(path, init, false);
  }
  if (!res.ok) {
    const j = (await res.json().catch(() => ({}))) as { error?: { message?: string }; message?: string };
    throw new Error(j.error?.message ?? j.message ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

async function refreshPortal(): Promise<boolean> {
  try {
    const res = await fetch('/api/portal/refresh', { method: 'POST', headers: { 'x-requested-with': 'synapse' }, credentials: 'same-origin' });
    if (!res.ok) return false;
    portalToken = ((await res.json()) as { accessToken: string }).accessToken;
    return true;
  } catch {
    return false;
  }
}

type Me = { id: string; email: string; name: string | null; mfaEnabled: boolean; account: { id: string; name: string | null } };
type Invoice = { id: string; invoice_number: string | null; doc_type: string; invoice_date: string; due_date: string | null; status: string; grand_total: number; balance_due: number; currency: string };

const money = (n: number, ccy = 'INR') => new Intl.NumberFormat('en-IN', { style: 'currency', currency: ccy, maximumFractionDigits: 2 }).format(n || 0);
const STATUS: Record<string, string> = { issued: 'Due', partially_paid: 'Part-paid', paid: 'Paid', cancelled: 'Cancelled' };

export function CustomerPortalPage() {
  const [phase, setPhase] = useState<'loading' | 'login' | 'activate' | 'in'>('loading');
  const [me, setMe] = useState<Me | null>(null);

  const token = new URLSearchParams(window.location.search).get('token');

  const boot = useCallback(async () => {
    if (token) {
      setPhase('activate');
      return;
    }
    const ok = await refreshPortal();
    if (!ok) {
      setPhase('login');
      return;
    }
    try {
      setMe(await pfetch<Me>('/api/portal/me'));
      setPhase('in');
    } catch {
      setPhase('login');
    }
  }, [token]);

  useEffect(() => {
    void boot();
  }, [boot]);

  return (
    <div className="portal-wrap">
      <style>{portalCss}</style>
      <div className="portal-card">
        {phase === 'loading' && <p className="muted">Loading…</p>}
        {phase === 'activate' && <ActivateForm token={token!} />}
        {phase === 'login' && <LoginForm onIn={(m) => { setMe(m); setPhase('in'); }} />}
        {phase === 'in' && me && <PortalHome me={me} onMe={setMe} onOut={() => { portalToken = null; setMe(null); setPhase('login'); }} />}
      </div>
    </div>
  );
}

function LoginForm({ onIn }: { onIn: (m: Me) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [mfa, setMfa] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await pfetch<{ accessToken?: string; mfaRequired?: boolean }>('/api/portal/login', { method: 'POST', body: { email, password, code: code.trim() || undefined } });
      if (r.mfaRequired) { setMfa(true); setBusy(false); return; }
      portalToken = r.accessToken!;
      onIn(await pfetch<Me>('/api/portal/me'));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="portal-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h1>Customer portal</h1>
      <p className="muted">Sign in to view your projects, invoices and account.</p>
      {err && <div className="portal-err">{err}</div>}
      <label>Email<input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} disabled={mfa} required /></label>
      <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} disabled={mfa} required /></label>
      {mfa && (
        <label>Authenticator code<input inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit code or a recovery code" required /></label>
      )}
      <button className="portal-btn" disabled={busy || !email || !password || (mfa && !code)}>{busy ? 'Signing in…' : mfa ? 'Verify & sign in' : 'Sign in'}</button>
      {mfa && (
        <button type="button" className="portal-link" onClick={() => { setMfa(false); setCode(''); setErr(null); }}>Back</button>
      )}
    </form>
  );
}

function Qr({ text }: { text: string }) {
  const svg = useMemo(() => {
    const q = qrcode(0, 'M');
    q.addData(text);
    q.make();
    return q.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  }, [text]);
  // generated locally from the otpauth URI; never sent to a third-party QR service
  return <div className="portal-qr" role="img" aria-label="QR code for your authenticator app" dangerouslySetInnerHTML={{ __html: svg }} />;
}

function Security({ me, onMe }: { me: Me; onMe: (m: Me) => void }) {
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => { setErr(null); setBusy(true); try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  const begin = () => run(async () => setSetup(await pfetch<{ secret: string; uri: string }>('/api/portal/mfa/setup', { method: 'POST' })));
  const enable = () => run(async () => { const r = await pfetch<{ recoveryCodes: string[] }>('/api/portal/mfa/enable', { method: 'POST', body: { code: code.trim() } }); setCodes(r.recoveryCodes); setSetup(null); setCode(''); onMe(await pfetch<Me>('/api/portal/me')); });
  const disable = () => run(async () => { await pfetch('/api/portal/mfa/disable', { method: 'POST', body: { code: code.trim() } }); setDisabling(false); setCode(''); onMe(await pfetch<Me>('/api/portal/me')); });

  if (codes)
    return (
      <div className="portal-panel">
        <h2>Save your recovery codes</h2>
        <p className="muted">Store these somewhere safe. Each one works once to sign in if you lose your authenticator app.</p>
        <div className="portal-codes">{codes.map((c) => <code key={c}>{c}</code>)}</div>
        <button className="portal-btn" onClick={() => setCodes(null)}>Done</button>
      </div>
    );
  return (
    <div>
      <div className="portal-row"><h2>Two-factor sign-in</h2><span className={me.mfaEnabled ? 'portal-tag on' : 'portal-tag'}>{me.mfaEnabled ? 'On' : 'Off'}</span></div>
      {err && <div className="portal-err">{err}</div>}
      {!me.mfaEnabled && !setup && (
        <div className="portal-panel">
          <p className="muted">Add an authenticator app (Google Authenticator, Authy, 1Password and the like) for a one-time code at sign-in. This is optional — you choose whether to use it.</p>
          <button className="portal-btn" disabled={busy} onClick={begin}>{busy ? '…' : 'Set up authenticator app'}</button>
        </div>
      )}
      {!me.mfaEnabled && setup && (
        <div className="portal-panel">
          <p className="muted">Scan this with your authenticator app, or enter the key by hand, then type the 6-digit code to turn it on.</p>
          <Qr text={setup.uri} />
          <label>Setup key<input readOnly value={setup.secret} onFocus={(e) => e.currentTarget.select()} /></label>
          <label>Code from your app<input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit code" /></label>
          <div className="portal-row">
            <button className="portal-btn" disabled={busy || code.trim().length < 6} onClick={enable}>{busy ? '…' : 'Turn on'}</button>
            <button className="portal-link" onClick={() => { setSetup(null); setCode(''); }}>Cancel</button>
          </div>
        </div>
      )}
      {me.mfaEnabled && !disabling && (
        <div className="portal-panel">
          <p className="muted">An authenticator app is protecting your sign-in.</p>
          <button className="portal-btn sm" onClick={() => setDisabling(true)}>Turn off</button>
        </div>
      )}
      {me.mfaEnabled && disabling && (
        <div className="portal-panel">
          <p className="muted">Enter a current code or a recovery code to turn two-factor off.</p>
          <label>Code<input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} placeholder="6-digit or recovery code" /></label>
          <div className="portal-row">
            <button className="portal-btn" disabled={busy || code.trim().length < 6} onClick={disable}>{busy ? '…' : 'Turn off two-factor'}</button>
            <button className="portal-link" onClick={() => { setDisabling(false); setCode(''); }}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ActivateForm({ token }: { token: string }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setErr(null);
    if (password !== confirm) { setErr('The two passwords do not match'); return; }
    setBusy(true);
    try {
      await pfetch('/api/portal/set-password', { method: 'POST', body: { token, password } });
      setDone(true);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (done)
    return (
      <div className="portal-form">
        <h1>Password set</h1>
        <p className="muted">Your password is set. You can now sign in.</p>
        <a className="portal-btn" href="/customer-portal">Go to sign in</a>
      </div>
    );
  return (
    <form className="portal-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <h1>Set your password</h1>
      <p className="muted">Choose a password to activate your portal access.</p>
      {err && <div className="portal-err">{err}</div>}
      <label>New password<input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
      <label>Confirm password<input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required /></label>
      <button className="portal-btn" disabled={busy || !password}>{busy ? 'Saving…' : 'Set password'}</button>
    </form>
  );
}

type Order = { id: string; order_number: string | null; status: string; fulfilment_status: string; payment_status: string; order_date: string; expected_delivery_date: string | null; grand_total: number; currency: string };
type Ticket = { id: string; ticket_number: string | null; name: string; status: string; priority: string; created_at: string };
type Doc = { id: string; name: string; content_type: string; size: number; kind: string; object_key: string; created_at: string };
type Tab = 'invoices' | 'orders' | 'tickets' | 'documents' | 'security';

function PortalHome({ me, onMe, onOut }: { me: Me; onMe: (m: Me) => void; onOut: () => void }) {
  const [tab, setTab] = useState<Tab>('invoices');
  const logout = async () => {
    await pfetch('/api/portal/logout', { method: 'POST' }).catch(() => {});
    onOut();
  };
  const TABS: [Tab, string][] = [['invoices', 'Invoices'], ['orders', 'Orders'], ['tickets', 'Support'], ['documents', 'Documents'], ['security', 'Security']];
  return (
    <div>
      <div className="portal-top">
        <div>
          <h1>{me.account.name ?? 'Your account'}</h1>
          <p className="muted">{me.name ?? me.email}</p>
        </div>
        <button className="portal-link" onClick={() => void logout()}>Sign out</button>
      </div>
      <div className="portal-tabs">
        {TABS.map(([k, l]) => (
          <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {tab === 'invoices' && <Invoices />}
      {tab === 'orders' && <Orders />}
      {tab === 'tickets' && <Tickets />}
      {tab === 'documents' && <Documents />}
      {tab === 'security' && <Security me={me} onMe={onMe} />}
    </div>
  );
}

function useList<T>(path: string) {
  const [data, setData] = useState<T[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { pfetch<{ items: T[] }>(path).then((r) => setData(r.items)).catch((e) => setErr((e as Error).message)); }, [path]);
  useEffect(() => { load(); }, [load]);
  return { data, err, reload: load };
}

function Invoices() {
  const { data, err } = useList<Invoice>('/api/portal/invoices');
  const outstanding = (data ?? []).reduce((s, i) => s + (i.doc_type === 'credit_note' ? 0 : i.balance_due), 0);
  return (
    <>
      {err && <div className="portal-err">{err}</div>}
      <div className="portal-kpi"><div><span>Outstanding</span><b>{money(outstanding)}</b></div><div><span>Invoices</span><b>{data?.length ?? '—'}</b></div></div>
      {!data ? <p className="muted">Loading…</p> : data.length === 0 ? <p className="muted">No invoices yet.</p> : (
        <table className="portal-table">
          <thead><tr><th>Number</th><th>Date</th><th>Due</th><th>Status</th><th style={{ textAlign: 'right' }}>Total</th><th style={{ textAlign: 'right' }}>Balance</th></tr></thead>
          <tbody>
            {data.map((i) => (
              <tr key={i.id}>
                <td>{i.invoice_number ?? '—'}{i.doc_type === 'credit_note' && <span className="portal-tag">credit note</span>}</td>
                <td>{i.invoice_date}</td><td>{i.due_date ?? '—'}</td><td>{STATUS[i.status] ?? i.status}</td>
                <td style={{ textAlign: 'right' }}>{money(i.grand_total, i.currency)}</td><td style={{ textAlign: 'right' }}>{money(i.balance_due, i.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function Orders() {
  const { data, err } = useList<Order>('/api/portal/orders');
  return (
    <>
      {err && <div className="portal-err">{err}</div>}
      {!data ? <p className="muted">Loading…</p> : data.length === 0 ? <p className="muted">No orders yet.</p> : (
        <table className="portal-table">
          <thead><tr><th>Order</th><th>Date</th><th>Delivery</th><th>Status</th><th>Fulfilment</th><th style={{ textAlign: 'right' }}>Total</th></tr></thead>
          <tbody>
            {data.map((o) => (
              <tr key={o.id}>
                <td>{o.order_number ?? '—'}</td><td>{o.order_date}</td><td>{o.expected_delivery_date ?? '—'}</td>
                <td>{o.status.replace(/_/g, ' ')}</td><td>{o.fulfilment_status.replace(/_/g, ' ')}</td>
                <td style={{ textAlign: 'right' }}>{money(o.grand_total, o.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function Tickets() {
  const { data, err, reload } = useList<Ticket>('/api/portal/tickets');
  const [raise, setRaise] = useState(false);
  return (
    <>
      <div className="portal-row"><h2>Support requests</h2><button className="portal-btn sm" onClick={() => setRaise(true)}>Raise a request</button></div>
      {err && <div className="portal-err">{err}</div>}
      {raise && <RaiseTicket onDone={() => { setRaise(false); reload(); }} onCancel={() => setRaise(false)} />}
      {!data ? <p className="muted">Loading…</p> : data.length === 0 ? <p className="muted">No support requests yet.</p> : (
        <table className="portal-table">
          <thead><tr><th>Ref</th><th>Subject</th><th>Priority</th><th>Status</th><th>Raised</th></tr></thead>
          <tbody>
            {data.map((t) => (
              <tr key={t.id}><td>{t.ticket_number ?? '—'}</td><td>{t.name}</td><td>{t.priority}</td><td>{t.status.replace(/_/g, ' ')}</td><td>{t.created_at.slice(0, 10)}</td></tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function RaiseTicket({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [subject, setSubject] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('normal');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      await pfetch('/api/portal/tickets', { method: 'POST', body: { subject, description: description || null, priority } });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="portal-panel">
      {err && <div className="portal-err">{err}</div>}
      <label>Subject<input value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
      <label>Details<textarea rows={4} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <label>Priority<select value={priority} onChange={(e) => setPriority(e.target.value)}><option value="low">Low</option><option value="normal">Normal</option><option value="high">High</option><option value="urgent">Urgent</option></select></label>
      <div className="portal-row">
        <button className="portal-btn" disabled={busy || !subject.trim()} onClick={() => void submit()}>{busy ? 'Sending…' : 'Submit request'}</button>
        <button className="portal-link" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function Documents() {
  const { data, err } = useList<Doc>('/api/portal/documents');
  const open = async (id: string) => {
    try {
      const r = await pfetch<{ url: string }>(`/api/portal/documents/${id}/url`);
      window.open(r.url, '_blank', 'noopener');
    } catch (e) {
      alert((e as Error).message);
    }
  };
  return (
    <>
      {err && <div className="portal-err">{err}</div>}
      {!data ? <p className="muted">Loading…</p> : data.length === 0 ? <p className="muted">No documents available.</p> : (
        <table className="portal-table">
          <thead><tr><th>Name</th><th>Type</th><th>Added</th><th /></tr></thead>
          <tbody>
            {data.map((d) => (
              <tr key={d.id}><td>{d.name}</td><td>{d.object_key}</td><td>{d.created_at.slice(0, 10)}</td><td style={{ textAlign: 'right' }}><button className="portal-link" onClick={() => void open(d.id)}>Download</button></td></tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

const portalCss = `
.portal-wrap{min-height:100vh;background:#f1f5f9;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a}
.portal-card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;box-shadow:0 10px 40px rgba(15,23,42,.08);width:min(820px,100%);padding:28px}
.portal-form{max-width:360px;margin:24px auto;display:flex;flex-direction:column;gap:12px}
.portal-form h1,.portal-top h1{font-size:22px;margin:0}
.portal-form label{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:600;color:#475569}
.portal-form input{padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:15px}
.portal-btn{display:inline-block;text-align:center;text-decoration:none;background:#4f46e5;color:#fff;border:0;border-radius:10px;padding:11px 16px;font-size:15px;font-weight:600;cursor:pointer}
.portal-btn:disabled{opacity:.5;cursor:default}
.portal-link{background:none;border:0;color:#4f46e5;font-weight:600;cursor:pointer}
.portal-err{background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;border-radius:10px;padding:10px 12px;font-size:14px}
.portal-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:16px}
.portal-kpi{display:flex;gap:12px;margin:12px 0 20px;flex-wrap:wrap}
.portal-kpi>div{flex:1;min-width:140px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px}
.portal-kpi span{display:block;font-size:12px;color:#64748b}
.portal-kpi b{font-size:20px}
.portal-table{width:100%;border-collapse:collapse;font-size:14px}
.portal-table th{text-align:left;border-bottom:2px solid #e2e8f0;padding:8px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
.portal-table td{border-bottom:1px solid #f1f5f9;padding:10px 8px}
.portal-tag{margin-left:6px;font-size:11px;background:#eef2ff;color:#4f46e5;border-radius:6px;padding:1px 6px}
.portal-foot{margin-top:20px;font-size:13px}
.portal-tabs{display:flex;gap:4px;border-bottom:1px solid #e2e8f0;margin:4px 0 16px;flex-wrap:wrap}
.portal-tabs button{background:none;border:0;border-bottom:2px solid transparent;padding:8px 12px;font-size:14px;font-weight:600;color:#64748b;cursor:pointer}
.portal-tabs button.on{color:#4f46e5;border-bottom-color:#4f46e5}
.portal-row{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:8px 0}
.portal-panel{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px;display:flex;flex-direction:column;gap:10px;margin-bottom:14px}
.portal-panel label{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:600;color:#475569}
.portal-panel input,.portal-panel select,.portal-panel textarea{padding:9px 11px;border:1px solid #cbd5e1;border-radius:9px;font-size:14px;font-family:inherit}
.portal-btn.sm{padding:7px 12px;font-size:13px}
.portal-panel h2{font-size:16px;margin:0}
.portal-qr{align-self:center;width:180px;height:180px;background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:6px}
.portal-qr svg{width:100%;height:100%;display:block}
.portal-codes{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
.portal-codes code{background:#0b1120;color:#e2e8f0;border-radius:8px;padding:8px 10px;font-size:14px;letter-spacing:.06em;text-align:center}
.portal-tag.on{background:#dcfce7;color:#166534}
.muted{color:#64748b}
@media (prefers-color-scheme:dark){.portal-wrap{background:#0b1120;color:#e2e8f0}.portal-card{background:#111827;border-color:#1f2937}.portal-kpi>div,.portal-form input,.portal-panel,.portal-panel input,.portal-panel select,.portal-panel textarea{background:#0b1120;border-color:#334155;color:#e2e8f0}.portal-table th{color:#94a3b8}.portal-tabs{border-color:#1f2937}}
`;
