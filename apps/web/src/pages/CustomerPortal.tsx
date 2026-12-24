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

// The workspace slug, carried in the invite/reset/view-as link (?ws=) and remembered after. The portal
// resolves the workspace by host, but on the shared app host (the apex) it needs this as X-Tenant —
// without it the apex shows "Unknown workspace".
const PORTAL_WS_KEY = 'synapse.portal.ws';
function portalWs(): string | null {
  try {
    const q = new URLSearchParams(window.location.search).get('ws');
    if (q) {
      try { localStorage.setItem(PORTAL_WS_KEY, q); } catch { /* storage unavailable */ }
      return q;
    }
    return localStorage.getItem(PORTAL_WS_KEY);
  } catch {
    return new URLSearchParams(window.location.search).get('ws');
  }
}

async function pfetch<T>(path: string, init: { method?: string; body?: unknown } = {}, retry = true): Promise<T> {
  const headers: Record<string, string> = { 'x-requested-with': 'synapse' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (portalToken) headers.authorization = `Bearer ${portalToken}`;
  const ws = portalWs();
  if (ws) headers['x-tenant'] = ws;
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
    const ws = portalWs();
    const res = await fetch('/api/portal/refresh', { method: 'POST', headers: { 'x-requested-with': 'synapse', ...(ws ? { 'x-tenant': ws } : {}) }, credentials: 'same-origin' });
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
const fmtBytes = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const STATUS: Record<string, string> = { issued: 'Due', partially_paid: 'Part-paid', paid: 'Paid', cancelled: 'Cancelled' };

export function CustomerPortalPage() {
  const [phase, setPhase] = useState<'loading' | 'login' | 'activate' | 'in'>('loading');
  const [me, setMe] = useState<Me | null>(null);

  const token = new URLSearchParams(window.location.search).get('token');
  // set by an admin "View as" of this client — shows an exit-to-admin banner (just the client's name)
  const viewAsCookie = (() => { try { return document.cookie.match(/(?:^|; )(portal_viewas_[^=]+)=([^;]*)/); } catch { return null; } })();
  const viewAs = viewAsCookie?.[2] ? decodeURIComponent(viewAsCookie[2]) : null;
  const exitViewAs = async () => {
    try { await pfetch('/api/portal/logout', { method: 'POST' }); } catch { /* ignore */ }
    if (viewAsCookie) document.cookie = `${viewAsCookie[1]}=; Max-Age=0; path=/`;
    window.location.href = '/';
  };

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

  const brand = <div className="portal-brand"><img src="/logo-mark.png" alt="" />Sanchalan<b>OS</b> <span className="portal-brand-by">by HRP AI LLP</span></div>;
  const viewAsBar = viewAs && (
    <div className="portal-viewas">
      <span>Admin preview — viewing as <b>{viewAs}</b></span>
      <button className="portal-btn sm" onClick={exitViewAs}>Exit view as</button>
    </div>
  );
  // Signed in → a full-width app page (header bar + content). Login / activate → a centred card.
  if (phase === 'in' && me) {
    return (
      <div className="portal-root">
        <style>{portalCss}</style>
        <header className="portal-appbar">{brand}</header>
        {viewAsBar}
        <main className="portal-main">
          <PortalHome me={me} onMe={setMe} onOut={() => { portalToken = null; setMe(null); setPhase('login'); }} />
        </main>
      </div>
    );
  }
  return (
    <div className="portal-root portal-authwrap">
      <style>{portalCss}</style>
      {brand}
      {viewAsBar}
      <div className="portal-card">
        {phase === 'loading' && <p className="muted">Loading…</p>}
        {phase === 'activate' && <ActivateForm token={token!} />}
        {phase === 'login' && <LoginForm onIn={(m) => { setMe(m); setPhase('in'); }} />}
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
type Tab = 'projects' | 'invoices' | 'orders' | 'tickets' | 'documents' | 'security';

function PortalHome({ me, onMe, onOut }: { me: Me; onMe: (m: Me) => void; onOut: () => void }) {
  const [tab, setTab] = useState<Tab>('projects');
  const logout = async () => {
    await pfetch('/api/portal/logout', { method: 'POST' }).catch(() => {});
    onOut();
  };
  const TABS: [Tab, string][] = [['projects', 'Projects'], ['invoices', 'Invoices'], ['orders', 'Orders'], ['tickets', 'Support'], ['security', 'Security']];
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
      {tab === 'projects' && <Projects />}
      {tab === 'invoices' && <Invoices />}
      {tab === 'orders' && <Orders />}
      {tab === 'tickets' && <Tickets />}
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

/* ─────────────────────────── client project workspace ─────────────────────────── */

type PProjectRow = { id: string; name: string; project_code: string | null; status: string; start_date: string | null; end_date: string | null; role: string };
type PProject = { id: string; name: string; project_code: string | null; work_key: string | null; status: string; start_date: string | null; end_date: string | null; description: string | null; role: string };
type WItem = { id: string; task_number: number; work_type: string; name: string; status: string; state: string | null; priority: string; assigneeNames: string[]; start_date: string | null; due_date: string | null; progress: number; story_points: number | null; sprint_id: string | null; epic_id: string | null; release_id: string | null; milestone_id: string | null };

const WSTAT: Record<string, string> = { open: 'Open', in_progress: 'In progress', review: 'Review', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
const MSTAT: Record<string, string> = { open: 'Open', in_progress: 'In progress', done: 'Done' };
const WTYPE: Record<string, string> = { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug', feature: 'Feature', spike: 'Spike', chore: 'Chore', subtask: 'Subtask' };
const ROLE_LABEL: Record<string, string> = { manager: 'Manager', member: 'Member', viewer: 'Viewer', client_admin: 'Client Admin', client_collaborator: 'Collaborator', client_viewer: 'Viewer' };
const itemKey = (wk: string | null, n: number) => (wk ? `${wk}-${n}` : `#${n}`);

function useObj<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let on = true;
    pfetch<T>(path).then((r) => on && setData(r)).catch((e) => on && setErr((e as Error).message));
    return () => { on = false; };
  }, [path, n]);
  return { data, err, reload: () => setN((x) => x + 1) };
}

function Projects() {
  const { data, err } = useObj<{ items: PProjectRow[] }>('/api/portal/projects');
  const [open, setOpen] = useState<string | null>(null);
  if (open) return <ProjectView id={open} onBack={() => setOpen(null)} />;
  return (
    <>
      {err && <div className="portal-err">{err}</div>}
      {!data ? <p className="muted">Loading…</p> : data.items.length === 0 ? <p className="muted">No projects have been shared with you yet.</p> : (
        <div className="portal-proj-grid">
          {data.items.map((p) => (
            <button key={p.id} className="portal-proj" onClick={() => setOpen(p.id)}>
              <b>{p.name}</b>
              <span className="muted">{p.project_code ?? ''} · {p.status.replace(/_/g, ' ')}</span>
              <span className="portal-tag">{ROLE_LABEL[p.role] ?? p.role}</span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

type Mod = 'dashboard' | 'tasks' | 'signoff' | 'board' | 'sprints' | 'epics' | 'queries' | 'releases' | 'documents' | 'gantt' | 'milestones' | 'time' | 'team';
const MODS: [Mod, string][] = [['dashboard', 'Dashboard'], ['tasks', 'Tasks'], ['signoff', 'Sign-off'], ['board', 'Boards'], ['sprints', 'Backlog & sprints'], ['epics', 'Epics'], ['queries', 'Queries/Feedback'], ['releases', 'Releases'], ['documents', 'Documents'], ['gantt', 'Gantt'], ['milestones', 'Milestones'], ['time', 'Time'], ['team', 'Team']];

function ProjectView({ id, onBack }: { id: string; onBack: () => void }) {
  const { data: proj, err } = useObj<PProject>(`/api/portal/projects/${id}`);
  const [mod, setMod] = useState<Mod>('dashboard');
  const wk = proj?.work_key ?? null;
  const canPost = !!proj && proj.role !== 'client_viewer';
  const { data: soList, reload: reloadSo } = useObj<SignoffItem[]>(`/api/portal/projects/${id}/signoff`);
  const soCount = soList?.length ?? 0;
  return (
    <div>
      <div className="portal-row"><button className="portal-link" onClick={onBack}>← Projects</button></div>
      {err && <div className="portal-err">{err}</div>}
      {!proj ? <p className="muted">Loading…</p> : (
        <>
          <div className="portal-top"><div><h1>{proj.name}</h1><p className="muted">{proj.project_code ?? ''} · {proj.status.replace(/_/g, ' ')} · you are {ROLE_LABEL[proj.role] ?? proj.role}</p></div></div>
          <div className="portal-pm">
            <nav>{MODS.map(([k, l]) => <button key={k} className={`${mod === k ? 'on' : ''}${k === 'signoff' && soCount > 0 ? ' portal-badge-tab' : ''}`} onClick={() => setMod(k)}>{l}{k === 'signoff' && soCount > 0 ? ` (${soCount})` : ''}</button>)}</nav>
            <div className="portal-pm-body">
              {mod === 'dashboard' && <Dashboard id={id} onOpen={setMod} />}
              {mod === 'tasks' && <Tasks id={id} wk={wk} canPost={canPost} />}
              {mod === 'signoff' && <Signoff projectId={id} items={soList} canPost={canPost} reload={reloadSo} />}
              {mod === 'board' && <Boards id={id} wk={wk} />}
              {mod === 'sprints' && <Sprints id={id} wk={wk} />}
              {mod === 'epics' && <Epics id={id} wk={wk} />}
              {mod === 'queries' && <Queries id={id} canPost={canPost} />}
              {mod === 'releases' && <Releases id={id} />}
              {mod === 'documents' && <ClientDocs id={id} />}
              {mod === 'gantt' && <Gantt id={id} wk={wk} />}
              {mod === 'milestones' && <Milestones id={id} />}
              {mod === 'time' && <Time id={id} />}
              {mod === 'team' && <TeamView id={id} />}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

type SignoffItem = { id: string; key: string; name: string; description: string | null; workType: string; dueDate: string | null; status: 'pending' | 'changes'; note: string | null; requestedAt: string | null };

function Signoff({ projectId, items, canPost, reload }: { projectId: string; items: SignoffItem[] | null; canPost: boolean; reload: () => void }) {
  if (!items) return <p className="muted">Loading…</p>;
  if (!items.length) return <p className="muted">Nothing is waiting for your sign-off right now. When the team marks an item for your approval, it will appear here.</p>;
  return (
    <>
      <div className="portal-callout">These items need your review and approval before the team starts work. You can edit the details, then approve — or send an item back with the changes you want.</div>
      <div className="portal-stack">
        {items.map((it) => <SignoffCard key={it.id} projectId={projectId} it={it} canPost={canPost} onDone={reload} />)}
      </div>
    </>
  );
}

function SignoffCard({ projectId, it, canPost, onDone }: { projectId: string; it: SignoffItem; canPost: boolean; onDone: () => void }) {
  const [name, setName] = useState(it.name);
  const [description, setDescription] = useState(it.description ?? '');
  const [dueDate, setDueDate] = useState(it.dueDate ?? '');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const dirty = name !== it.name || description !== (it.description ?? '') || dueDate !== (it.dueDate ?? '');
  const patchEdits = () => pfetch(`/api/portal/projects/${projectId}/signoff/${it.id}`, { method: 'PATCH', body: { name: name.trim(), description: description || null, dueDate: dueDate || null } });
  const saveEdits = async () => {
    setErr(null); setBusy('save');
    try { await patchEdits(); onDone(); } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  const decide = async (decision: 'approve' | 'changes') => {
    if (decision === 'changes' && !note.trim()) { setErr('Add a note describing the changes you need.'); return; }
    setErr(null); setBusy(decision);
    try {
      if (dirty) await patchEdits();
      await pfetch(`/api/portal/projects/${projectId}/signoff/${it.id}/decision`, { method: 'POST', body: { decision, note: note.trim() || null } });
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <div className="portal-panel">
      <div className="portal-row">
        <b className="mono">{it.key}</b>
        <span className="muted">{WTYPE[it.workType] ?? it.workType}</span>
        <span className={`portal-pill ${it.status === 'changes' ? 's-review' : 's-open'}`}>{it.status === 'changes' ? 'Changes requested' : 'Awaiting your approval'}</span>
      </div>
      {it.status === 'changes' && it.note && <div className="muted small">Your earlier note: \u201c{it.note}\u201d</div>}
      {canPost ? (
        <>
          <label>Title<input value={name} onChange={(e) => setName(e.target.value)} /></label>
          <label>Description<textarea rows={6} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Describe what you expect from this item." /></label>
          <label>Target date<input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></label>
          {err && <div className="portal-err">{err}</div>}
          <div className="portal-row">
            <button className="portal-btn" disabled={!!busy || !name.trim()} onClick={() => void decide('approve')}>{busy === 'approve' ? 'Approving\u2026' : (dirty ? 'Save & approve' : 'Approve')}</button>
            <button className="portal-btn sm" disabled={!!busy || !dirty} onClick={() => void saveEdits()}>{busy === 'save' ? 'Saving\u2026' : 'Save edits'}</button>
          </div>
          <details className="portal-details">
            <summary>Request changes instead</summary>
            <textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="What needs to change before you can approve?" />
            <button className="portal-btn sm" disabled={!!busy || !note.trim()} onClick={() => void decide('changes')}>{busy === 'changes' ? 'Sending\u2026' : 'Send back with changes'}</button>
          </details>
        </>
      ) : (
        <>
          <h3 style={{ margin: '6px 0' }}>{it.name}</h3>
          <div className="muted" style={{ whiteSpace: 'pre-wrap' }}>{it.description || 'No description.'}</div>
          {it.dueDate && <p className="muted small">Target date: {it.dueDate}</p>}
          <p className="muted small">Ask a colleague with edit access to approve this item.</p>
        </>
      )}
    </div>
  );
}

function ItemRow({ it, wk }: { it: WItem; wk: string | null }) {
  return (
    <tr>
      <td className="mono">{itemKey(wk, it.task_number)}</td>
      <td>{WTYPE[it.work_type] ?? it.work_type}</td>
      <td>{it.name}</td>
      <td><span className={`portal-pill s-${it.status}`}>{WSTAT[it.status] ?? it.status}</span></td>
      <td>{it.assigneeNames.length ? it.assigneeNames.join(', ') : '—'}</td>
      <td>{it.due_date ?? '—'}</td>
    </tr>
  );
}
const ItemTable = ({ items, wk, empty }: { items: WItem[]; wk: string | null; empty: string }) =>
  items.length === 0 ? <p className="muted">{empty}</p> : (
    <table className="portal-table"><thead><tr><th>Key</th><th>Type</th><th>Name</th><th>Status</th><th>Assignees</th><th>Due</th></tr></thead><tbody>{items.map((it) => <ItemRow key={it.id} it={it} wk={wk} />)}</tbody></table>
  );

function Tasks({ id, wk, canPost }: { id: string; wk: string | null; canPost: boolean }) {
  const { data, err, reload } = useObj<{ items: WItem[] }>(`/api/portal/projects/${id}/tasks`);
  const [raise, setRaise] = useState(false);
  return (
    <>
      {canPost && <div className="portal-row"><h3 style={{ margin: 0 }}>Work items</h3><button className="portal-btn sm" onClick={() => setRaise((v) => !v)}>{raise ? 'Close' : 'Raise a bug / request'}</button></div>}
      {raise && <RaiseWork id={id} onDone={() => { setRaise(false); reload(); }} onCancel={() => setRaise(false)} />}
      {err && <div className="portal-err">{err}</div>}
      {!data ? <p className="muted">Loading…</p> : <ItemTable items={data.items} wk={wk} empty="No work items yet." />}
    </>
  );
}

function RaiseWork({ id, onDone, onCancel }: { id: string; onDone: () => void; onCancel: () => void }) {
  const [kind, setKind] = useState<'bug' | 'feature'>('bug');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('medium');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      await pfetch(`/api/portal/projects/${id}/work`, { method: 'POST', body: { kind, name, description: description || null, priority } });
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="portal-panel">
      {err && <div className="portal-err">{err}</div>}
      <label>Type<select value={kind} onChange={(e) => setKind(e.target.value as 'bug' | 'feature')}><option value="bug">Bug</option><option value="feature">Feature request</option></select></label>
      <label>Title<input value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'bug' ? 'What went wrong?' : 'What would you like?'} /></label>
      <label>Details<textarea rows={4} value={description} onChange={(e) => setDescription(e.target.value)} /></label>
      <label>Priority<select value={priority} onChange={(e) => setPriority(e.target.value)}><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option><option value="urgent">Urgent</option></select></label>
      <p className="muted">This goes straight to the team's current sprint and they'll be notified.</p>
      <div className="portal-row">
        <button className="portal-btn" disabled={busy || !name.trim()} onClick={() => void submit()}>{busy ? 'Submitting…' : 'Submit'}</button>
        <button className="portal-link" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

// a work item's status maps onto the board column's status category (mirrors the staff board)
const CATEGORY_OF: Record<string, string> = { open: 'todo', in_progress: 'in_progress', review: 'review', blocked: 'blocked', done: 'done', cancelled: 'cancelled' };
function Boards({ id, wk }: { id: string; wk: string | null }) {
  const { data, err } = useObj<{ boards: { id: string; name: string; columns: { name: string; states?: string[]; categories?: string[] }[] }[]; items: WItem[] }>(`/api/portal/projects/${id}/boards`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.boards.length) return <p className="muted">No boards configured.</p>;
  const colFor = (cols: { states?: string[]; categories?: string[] }[], it: WItem) => {
    // match by the item's workflow state first, then fall back to its status category
    const byState = it.state ? cols.findIndex((c) => (c.states ?? []).includes(it.state!)) : -1;
    if (byState >= 0) return byState;
    const cat = CATEGORY_OF[it.status] ?? 'todo';
    const byCat = cols.findIndex((c) => (c.categories ?? []).includes(cat));
    return byCat >= 0 ? byCat : 0;
  };
  return (
    <>
      {data.boards.map((b) => {
        const cols = Array.isArray(b.columns) ? b.columns : [];
        const buckets: WItem[][] = cols.map(() => []);
        for (const it of data.items) if (it.status !== 'cancelled') buckets[colFor(cols, it)]?.push(it);
        return (
          <div key={b.id} className="portal-sub">
            <h3>{b.name}</h3>
            <div className="portal-board">
              {cols.map((c, i) => (
                <div key={i} className="portal-col">
                  <div className="portal-col-h">{c.name} <span className="muted">{buckets[i]?.length ?? 0}</span></div>
                  {(buckets[i] ?? []).map((it) => (
                    <div key={it.id} className="portal-card2"><span className="mono">{itemKey(wk, it.task_number)}</span> {it.name}</div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}

function Sprints({ id, wk }: { id: string; wk: string | null }) {
  const { data, err } = useObj<{ sprints: { id: string; name: string; goal: string | null; start_date: string; end_date: string; status: string }[]; items: WItem[] }>(`/api/portal/projects/${id}/sprints`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  const backlog = data.items.filter((i) => !i.sprint_id && i.status !== 'done' && i.status !== 'cancelled');
  return (
    <>
      {data.sprints.map((s) => (
        <div key={s.id} className="portal-sub">
          <h3>{s.name} <span className="portal-tag">{s.status}</span></h3>
          <p className="muted">{s.start_date} → {s.end_date}{s.goal ? ` · ${s.goal}` : ''}</p>
          <ItemTable items={data.items.filter((i) => i.sprint_id === s.id)} wk={wk} empty="No items in this sprint." />
        </div>
      ))}
      <div className="portal-sub"><h3>Backlog</h3><ItemTable items={backlog} wk={wk} empty="Backlog is empty." /></div>
    </>
  );
}

function Epics({ id, wk }: { id: string; wk: string | null }) {
  const { data, err } = useObj<{ items: { id: string; task_number: number; name: string; status: string; progress: number; due_date: string | null; child_count: number; child_done: number }[] }>(`/api/portal/projects/${id}/epics`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.items.length) return <p className="muted">No epics yet.</p>;
  return (
    <table className="portal-table"><thead><tr><th>Key</th><th>Epic</th><th>Status</th><th>Children</th><th>Progress</th><th>Due</th></tr></thead><tbody>
      {data.items.map((e) => (
        <tr key={e.id}><td className="mono">{itemKey(wk, e.task_number)}</td><td>{e.name}</td><td><span className={`portal-pill s-${e.status}`}>{WSTAT[e.status] ?? e.status}</span></td><td>{e.child_done}/{e.child_count}</td><td>{e.child_count ? Math.round((e.child_done / e.child_count) * 100) : e.progress}%</td><td>{e.due_date ?? '—'}</td></tr>
      ))}
    </tbody></table>
  );
}

type PQuery = { id: string; kind: string; subject: string; body: string | null; rating: number | null; status: string; answer: string | null; answered_at: string | null; answered_by: string | null; raised_by: string | null; created_at: string };
const QKIND: Record<string, string> = { query: 'Question', feedback: 'Feedback', support: 'Support' };

function Queries({ id, canPost }: { id: string; canPost: boolean }) {
  const { data, err, reload } = useObj<{ items: PQuery[]; canPost: boolean }>(`/api/portal/projects/${id}/queries`);
  const [post, setPost] = useState(false);
  return (
    <>
      {canPost && <div className="portal-row"><h3 style={{ margin: 0 }}>Questions & feedback</h3><button className="portal-btn sm" onClick={() => setPost((v) => !v)}>{post ? 'Close' : 'Ask / give feedback'}</button></div>}
      {post && <PostQuery id={id} onDone={() => { setPost(false); reload(); }} onCancel={() => setPost(false)} />}
      {err && <div className="portal-err">{err}</div>}
      {!data ? <p className="muted">Loading…</p> : data.items.length === 0 ? <p className="muted">Nothing here yet. Ask a question or share feedback and the team will respond.</p> : (
        <div className="portal-qlist">
          {data.items.map((q) => (
            <div key={q.id} className="portal-qitem">
              <div className="portal-row"><b>{q.subject}</b><span className={`portal-pill s-${q.status === 'answered' ? 'done' : q.status === 'closed' ? 'cancelled' : 'open'}`}>{q.status}</span></div>
              <p className="muted" style={{ margin: '2px 0' }}>{QKIND[q.kind] ?? q.kind}{q.rating ? ` · ${'★'.repeat(q.rating)}${'☆'.repeat(5 - q.rating)}` : ''} · {q.created_at.slice(0, 10)}{q.raised_by ? ` · ${q.raised_by}` : ''}</p>
              {q.body && <p style={{ whiteSpace: 'pre-wrap', margin: '4px 0' }}>{q.body}</p>}
              {q.answer && <div className="portal-answer"><b>Reply{q.answered_by ? ` · ${q.answered_by}` : ''}</b><p style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0' }}>{q.answer}</p></div>}
            </div>
          ))}
        </div>
      )}
    </>
  );
}

function PostQuery({ id, onDone, onCancel }: { id: string; onDone: () => void; onCancel: () => void }) {
  const [kind, setKind] = useState('query');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [rating, setRating] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true); setErr(null);
    try {
      await pfetch(`/api/portal/projects/${id}/queries`, { method: 'POST', body: { kind, subject, body: body || null, rating: kind === 'feedback' && rating ? rating : undefined } });
      onDone();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="portal-panel">
      {err && <div className="portal-err">{err}</div>}
      <label>Type<select value={kind} onChange={(e) => setKind(e.target.value)}><option value="query">Question</option><option value="feedback">Feedback</option><option value="support">Support</option></select></label>
      <label>Subject<input value={subject} onChange={(e) => setSubject(e.target.value)} /></label>
      <label>Message<textarea rows={4} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      {kind === 'feedback' && (
        <label>Rating<div className="portal-stars">{[1, 2, 3, 4, 5].map((n) => <button type="button" key={n} className={n <= rating ? 'on' : ''} onClick={() => setRating(n)}>★</button>)}</div></label>
      )}
      <div className="portal-row">
        <button className="portal-btn" disabled={busy || !subject.trim()} onClick={() => void submit()}>{busy ? 'Sending…' : 'Send'}</button>
        <button className="portal-link" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

type PChannel = { id: string; platform: string; method: string; target: string | null; url: string | null; build_ref: string | null; notes: string | null; files: { id: string; name: string; content_type: string; size: number }[] };
type PRelease = { id: string; name: string; version: string | null; target_date: string | null; status: string; released_at: string | null; notes: string | null; item_count: number; channels: PChannel[] };
const METHOD_LABEL: Record<string, string> = { deploy: 'Deployment', email: 'Email', google_drive: 'Google Drive', onedrive: 'OneDrive', sharepoint: 'SharePoint', download_link: 'Download link', play_store: 'Play Store', app_store: 'App Store', testflight: 'TestFlight', microsoft_store: 'Microsoft Store', other: 'Other' };
function Releases({ id }: { id: string }) {
  const { data, err } = useObj<{ items: PRelease[] }>(`/api/portal/projects/${id}/releases`);
  const [open, setOpen] = useState<string | null>(null);
  const download = async (fileId: string) => {
    try {
      const r = await pfetch<{ url: string }>(`/api/portal/projects/${id}/releases/files/${fileId}/url`);
      window.open(r.url, '_blank', 'noopener');
    } catch (e) { alert((e as Error).message); }
  };
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return data.items.length === 0 ? <p className="muted">No releases yet.</p> : (
    <div className="portal-qlist">
      {data.items.map((r) => {
        const isOpen = open === r.id;
        const downloads = r.channels.reduce((n, c) => n + c.files.length + (c.url ? 1 : 0), 0);
        return (
          <div key={r.id} className="portal-qitem">
            <button className="portal-rhead" onClick={() => setOpen(isOpen ? null : r.id)}>
              <span className="portal-row" style={{ flex: 1, margin: 0 }}>
                <b>{r.name}{r.version ? ` · ${r.version}` : ''}</b>
                <span className={`portal-pill s-${r.status === 'released' ? 'done' : 'open'}`}>{r.status.replace(/_/g, ' ')}</span>
              </span>
              <span className="muted" style={{ fontSize: 13 }}>{isOpen ? '▲' : '▼'}</span>
            </button>
            <p className="muted" style={{ margin: '2px 0' }}>{r.released_at ? `Released ${r.released_at}` : r.target_date ? `Target ${r.target_date}` : '—'} · {r.item_count} item{r.item_count === 1 ? '' : 's'}{downloads ? ` · ${downloads} download${downloads === 1 ? '' : 's'}` : ''}</p>
            {isOpen && (
              <div style={{ marginTop: 8 }}>
                {r.notes && <p style={{ whiteSpace: 'pre-wrap', margin: '0 0 10px' }}>{r.notes}</p>}
                {r.channels.length === 0 ? <p className="muted">No downloadable artifacts for this release yet.</p> : r.channels.map((c) => (
                  <div key={c.id} className="portal-chan">
                    <div className="portal-row" style={{ margin: 0 }}><b>{METHOD_LABEL[c.method] ?? c.method}</b><span className="portal-tag">{c.platform}</span></div>
                    {c.build_ref && <div className="muted" style={{ fontSize: 13 }}>Build {c.build_ref}</div>}
                    {c.notes && <div className="muted" style={{ fontSize: 13 }}>{c.notes}</div>}
                    <div className="portal-arts">
                      {c.url && <a className="portal-art" href={c.url} target="_blank" rel="noopener noreferrer"><span>↗ Open {METHOD_LABEL[c.method] ?? 'link'}</span><span className="muted">{c.target ?? c.platform}</span></a>}
                      {c.files.map((f) => (
                        <button key={f.id} className="portal-art" onClick={() => void download(f.id)} title={fmtBytes(f.size)}>
                          <span>⬇ {f.name}</span><span className="muted">{fmtBytes(f.size)}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ClientDocs({ id }: { id: string }) {
  const { data, err } = useObj<{ items: { id: string; title: string; category: string; notes: string | null; file_name: string; content_type: string; size: number; created_at: string }[] }>(`/api/portal/projects/${id}/documents`);
  const open = async (docId: string) => {
    try {
      const r = await pfetch<{ url: string }>(`/api/portal/projects/${id}/documents/${docId}/url`);
      window.open(r.url, '_blank', 'noopener');
    } catch (e) { alert((e as Error).message); }
  };
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return data.items.length === 0 ? <p className="muted">No documents have been shared with you yet.</p> : (
    <table className="portal-table"><thead><tr><th>Title</th><th>Category</th><th>Added</th><th /></tr></thead><tbody>
      {data.items.map((d) => (
        <tr key={d.id}><td>{d.title}<div className="muted">{d.file_name} · {fmtBytes(d.size)}</div></td><td>{d.category}</td><td>{d.created_at.slice(0, 10)}</td><td style={{ textAlign: 'right' }}><button className="portal-link" onClick={() => void open(d.id)}>Download</button></td></tr>
      ))}
    </tbody></table>
  );
}

type Dash = {
  totalItems: number; done: number; percentDone: number; statusCounts: Record<string, number>; openQueries: number;
  activeSprint: { name: string; start_date: string; end_date: string; items: number; items_done: number } | null;
  milestones: { total: number; done: number }; releases: { total: number; released: number };
};
const STATUS_COLOR: Record<string, string> = { open: '#94a3b8', in_progress: '#086fb8', review: '#eab308', blocked: '#ef4444', done: '#22c55e', cancelled: '#cbd5e1' };
function Dashboard({ id, onOpen }: { id: string; onOpen: (m: Mod) => void }) {
  const { data, err } = useObj<Dash>(`/api/portal/projects/${id}/dashboard`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  const order = ['open', 'in_progress', 'review', 'blocked', 'done', 'cancelled'];
  const segs = order.filter((s) => (data.statusCounts[s] ?? 0) > 0);
  const total = data.totalItems || 1;
  return (
    <div className="portal-dash">
      <div className="portal-kpi">
        <div><span>Overall progress</span><b>{data.percentDone}%</b></div>
        <div><span>Work items</span><b>{data.done}/{data.totalItems}</b></div>
        <div><span>Milestones</span><b>{data.milestones.done}/{data.milestones.total}</b></div>
        <div><span>Releases</span><b>{data.releases.released}/{data.releases.total}</b></div>
        <div><span>Open questions</span><b>{data.openQueries}</b></div>
      </div>

      <div className="portal-sub">
        <h3>Work status</h3>
        {data.totalItems === 0 ? <p className="muted">No work items yet.</p> : (
          <>
            <div className="portal-stack">{segs.map((s) => <div key={s} style={{ width: `${((data.statusCounts[s] ?? 0) / total) * 100}%`, background: STATUS_COLOR[s] }} title={`${WSTAT[s] ?? s}: ${data.statusCounts[s]}`} />)}</div>
            <div className="portal-legend">{segs.map((s) => <span key={s}><i style={{ background: STATUS_COLOR[s] }} />{WSTAT[s] ?? s} ({data.statusCounts[s]})</span>)}</div>
          </>
        )}
      </div>

      <div className="portal-sub">
        <h3>Current sprint</h3>
        {!data.activeSprint ? <p className="muted">No active sprint.</p> : (
          <div className="portal-card2" style={{ cursor: 'pointer' }} onClick={() => onOpen('sprints')}>
            <b>{data.activeSprint.name}</b>
            <div className="muted">{data.activeSprint.start_date} → {data.activeSprint.end_date}</div>
            <div className="portal-gantt-track" style={{ marginTop: 8 }}><div className="portal-gantt-bar s-done" style={{ left: 0, width: `${data.activeSprint.items ? (data.activeSprint.items_done / data.activeSprint.items) * 100 : 0}%` }} /></div>
            <div className="muted" style={{ marginTop: 4 }}>{data.activeSprint.items_done}/{data.activeSprint.items} items done</div>
          </div>
        )}
      </div>
    </div>
  );
}

function Gantt({ id, wk }: { id: string; wk: string | null }) {
  const { data, err } = useObj<{ items: WItem[] }>(`/api/portal/projects/${id}/gantt`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.items.length) return <p className="muted">No scheduled items (give work items a start and due date to see them here).</p>;
  const t = (d: string) => Date.parse(`${d}T00:00:00Z`);
  const min = Math.min(...data.items.map((i) => t(i.start_date!)));
  const max = Math.max(...data.items.map((i) => t(i.due_date!)));
  const span = Math.max(max - min, 86400000);
  const fmt = (ms: number) => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => fmt(min + span * f));
  const today = Date.now();
  const todayPct = today >= min && today <= max ? ((today - min) / span) * 100 : null;
  return (
    <div className="portal-gantt">
      <div className="portal-gantt-axis">{ticks.map((d, k) => <span key={k}>{d}</span>)}</div>
      {data.items.map((i) => {
        const left = ((t(i.start_date!) - min) / span) * 100;
        const width = Math.max(((t(i.due_date!) - t(i.start_date!)) / span) * 100, 1.5);
        return (
          <div key={i.id} className="portal-gantt-row">
            <div className="portal-gantt-label"><span className="mono">{itemKey(wk, i.task_number)}</span> {i.name}</div>
            <div className="portal-gantt-track">
              {todayPct !== null && <div className="portal-gantt-today" style={{ left: `${todayPct}%` }} title="Today" />}
              <div className={`portal-gantt-bar s-${i.status}`} style={{ left: `${left}%`, width: `${width}%` }} title={`${i.start_date} → ${i.due_date}`} />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function Milestones({ id }: { id: string }) {
  const { data, err } = useObj<{ items: { id: string; name: string; start_date: string | null; due_date: string | null; status: string; task_count: number; task_done: number }[] }>(`/api/portal/projects/${id}/milestones`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return data.items.length === 0 ? <p className="muted">No milestones yet.</p> : (
    <table className="portal-table"><thead><tr><th>Milestone</th><th>Status</th><th>Start</th><th>Due</th><th>Progress</th></tr></thead><tbody>
      {data.items.map((m) => <tr key={m.id}><td>{m.name}</td><td><span className={`portal-pill s-${m.status === 'done' ? 'done' : m.status === 'in_progress' ? 'in_progress' : 'open'}`}>{MSTAT[m.status] ?? m.status}</span></td><td>{m.start_date ?? '—'}</td><td>{m.due_date ?? '—'}</td><td>{m.task_count ? `${m.task_done}/${m.task_count}` : '—'}</td></tr>)}
    </tbody></table>
  );
}

function Time({ id }: { id: string }) {
  const { data, err } = useObj<{ items: { id: string; work_date: string; minutes: number; notes: string | null; billable: boolean; person: string | null; task: string | null; task_number: number | null }[]; totalHours: number }>(`/api/portal/projects/${id}/time`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="portal-kpi"><div><span>Logged hours</span><b>{data.totalHours}</b></div><div><span>Entries</span><b>{data.items.length}</b></div></div>
      {data.items.length === 0 ? <p className="muted">No time logged yet.</p> : (
        <table className="portal-table"><thead><tr><th>Date</th><th>Who</th><th>Task</th><th>Hours</th><th>Note</th></tr></thead><tbody>
          {data.items.map((e) => <tr key={e.id}><td>{e.work_date}</td><td>{e.person ?? '—'}</td><td>{e.task ?? '—'}</td><td>{Math.round((e.minutes / 60) * 10) / 10}</td><td>{e.notes ?? ''}</td></tr>)}
        </tbody></table>
      )}
    </>
  );
}

function TeamView({ id }: { id: string }) {
  const { data, err } = useObj<{ staff: { full_name: string | null; role: string }[]; clients: { full_name: string | null; email: string; role: string }[] }>(`/api/portal/projects/${id}/team`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return (
    <>
      <div className="portal-sub"><h3>Project team</h3>
        {data.staff.length === 0 ? <p className="muted">No team members.</p> : <ul className="portal-list">{data.staff.map((s, i) => <li key={i}>{s.full_name ?? '—'} <span className="muted">· {ROLE_LABEL[s.role] ?? s.role}</span></li>)}</ul>}
      </div>
      <div className="portal-sub"><h3>Client access</h3>
        {data.clients.length === 0 ? <p className="muted">No client members.</p> : <ul className="portal-list">{data.clients.map((c, i) => <li key={i}>{c.full_name ?? c.email} <span className="muted">· {ROLE_LABEL[c.role] ?? c.role}</span></li>)}</ul>}
      </div>
    </>
  );
}

const portalCss = `
.portal-root{min-height:100vh;background:#f8fafc;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a}
.portal-authwrap{display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:48px 16px;background:#f1f5f9}
.portal-appbar{display:flex;align-items:center;background:#fff;border-bottom:1px solid #e2e8f0;padding:12px 24px;position:sticky;top:0;z-index:5}
.portal-appbar .portal-brand{margin:0;justify-content:flex-start}
.portal-main{width:min(1180px,100%);margin:0 auto;padding:24px 20px 48px}
.portal-card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;box-shadow:0 10px 40px rgba(15,23,42,.08);width:min(420px,100%);padding:28px}
.portal-form{max-width:360px;margin:24px auto;display:flex;flex-direction:column;gap:12px}
.portal-form h1,.portal-top h1{font-size:22px;margin:0}
.portal-form label{display:flex;flex-direction:column;gap:4px;font-size:13px;font-weight:600;color:#475569}
.portal-form input{padding:10px 12px;border:1px solid #cbd5e1;border-radius:10px;font-size:15px}
.portal-btn{display:inline-block;text-align:center;text-decoration:none;background:#086fb8;color:#fff;border:0;border-radius:10px;padding:11px 16px;font-size:15px;font-weight:600;cursor:pointer}
.portal-btn:disabled{opacity:.5;cursor:default}
.portal-link{background:none;border:0;color:#086fb8;font-weight:600;cursor:pointer}
.portal-err{background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;border-radius:10px;padding:10px 12px;font-size:14px}
.portal-top{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;margin-bottom:16px}
.portal-kpi{display:flex;gap:12px;margin:12px 0 20px;flex-wrap:wrap}
.portal-kpi>div{flex:1;min-width:140px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px}
.portal-kpi span{display:block;font-size:12px;color:#64748b}
.portal-kpi b{font-size:20px}
.portal-table{width:100%;border-collapse:collapse;font-size:14px}
.portal-table th{text-align:left;border-bottom:2px solid #e2e8f0;padding:8px;color:#64748b;font-size:12px;text-transform:uppercase;letter-spacing:.03em}
.portal-table td{border-bottom:1px solid #f1f5f9;padding:10px 8px}
.portal-tag{margin-left:6px;font-size:11px;background:#e3f1fb;color:#086fb8;border-radius:6px;padding:1px 6px}
.portal-foot{margin-top:20px;font-size:13px}
.portal-tabs{display:flex;gap:4px;border-bottom:1px solid #e2e8f0;margin:4px 0 16px;flex-wrap:wrap}
.portal-tabs button{background:none;border:0;border-bottom:2px solid transparent;padding:8px 12px;font-size:14px;font-weight:600;color:#64748b;cursor:pointer}
.portal-tabs button.on{color:#086fb8;border-bottom-color:#086fb8}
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
.portal-viewas{width:min(1180px,100%);margin:12px auto 0;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 14px;background:#b45309;color:#fff;border-radius:10px;font-size:14px}
.portal-viewas .portal-btn{background:#fff;color:#b45309}
.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#64748b}
.portal-proj-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;margin-top:8px}
.portal-proj{display:flex;flex-direction:column;gap:4px;align-items:flex-start;text-align:left;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:14px;cursor:pointer;font:inherit;color:inherit}
.portal-proj b{font-size:15px}
.portal-pm{display:flex;gap:16px;align-items:flex-start}
.portal-pm nav{display:flex;flex-direction:column;gap:2px;min-width:160px;flex:0 0 auto}
.portal-pm nav button{text-align:left;background:none;border:0;border-radius:8px;padding:8px 10px;font-size:14px;color:#475569;cursor:pointer;font-weight:500}
.portal-pm nav button.on{background:#e3f1fb;color:#086fb8;font-weight:600}
.portal-pm-body{flex:1;min-width:0}
.portal-sub{margin-bottom:18px}
.portal-sub h3{font-size:15px;margin:0 0 6px}
.portal-list{margin:4px 0;padding-left:18px;font-size:14px;line-height:1.7}
.portal-board{display:flex;gap:10px;overflow-x:auto;padding-bottom:6px}
.portal-col{flex:0 0 200px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px}
.portal-col-h{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.03em;color:#64748b;margin-bottom:6px}
.portal-card2{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:7px 9px;font-size:13px;margin-bottom:6px}
.portal-pill{display:inline-block;font-size:12px;border-radius:6px;padding:1px 7px;background:#f1f5f9;color:#475569}
.portal-pill.s-done{background:#dcfce7;color:#166534}.portal-pill.s-in_progress{background:#dbeafe;color:#1e40af}.portal-pill.s-review{background:#fef9c3;color:#854d0e}.portal-pill.s-blocked{background:#fee2e2;color:#b91c1c}.portal-pill.s-cancelled{background:#f1f5f9;color:#94a3b8}
.portal-gantt{font-size:13px}
.portal-gantt-row{display:flex;align-items:center;gap:10px;margin-bottom:5px}
.portal-gantt-label{flex:0 0 220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.portal-gantt-track{position:relative;flex:1;height:16px;background:#f1f5f9;border-radius:6px}
.portal-gantt-bar{position:absolute;top:2px;height:12px;border-radius:6px;background:#086fb8}
.portal-gantt-bar.s-done{background:#22c55e}.portal-gantt-bar.s-blocked{background:#ef4444}.portal-gantt-bar.s-review{background:#eab308}
.portal-gantt-today{position:absolute;top:-2px;bottom:-2px;width:2px;background:#f97316;z-index:1}
.portal-dash{display:flex;flex-direction:column;gap:18px}
.portal-stack{display:flex;height:22px;border-radius:7px;overflow:hidden;background:#f1f5f9}
.portal-stack>div{min-width:2px}
.portal-legend{display:flex;flex-wrap:wrap;gap:12px;margin-top:8px;font-size:12px;color:#475569}
.portal-legend span{display:inline-flex;align-items:center;gap:5px}
.portal-legend i{width:10px;height:10px;border-radius:3px;display:inline-block}
.portal-qlist{display:flex;flex-direction:column;gap:12px}
.portal-qitem{border:1px solid #e2e8f0;border-radius:10px;padding:12px 14px;background:#fff}
.portal-answer{margin-top:8px;padding:10px 12px;background:#e3f1fb;border-radius:8px;font-size:14px}
.portal-answer b{color:#075492}
.portal-arts{display:flex;flex-wrap:wrap;gap:8px;margin-top:8px}
.portal-art{display:flex;flex-direction:column;align-items:flex-start;gap:2px;border:1px solid #cfe3f5;background:#f4f9fd;color:#075492;border-radius:8px;padding:8px 12px;font-size:13px;font-weight:600;cursor:pointer;text-align:left}
.portal-art .muted{font-weight:500}
.portal-stars{display:flex;gap:4px}
.portal-stars button{background:none;border:0;font-size:22px;line-height:1;color:#cbd5e1;cursor:pointer;padding:0}
.portal-stars button.on{color:#f5b301}
.portal-rhead{display:flex;align-items:center;gap:10px;width:100%;background:none;border:0;padding:0;cursor:pointer;font:inherit;color:inherit;text-align:left}
.portal-chan{border-top:1px solid #f1f5f9;padding:10px 0 2px}
.portal-art{text-decoration:none}
@media (max-width:640px){.portal-pm{flex-direction:column}.portal-pm nav{flex-direction:row;flex-wrap:wrap;min-width:0}.portal-gantt-label{flex-basis:120px}}
.muted{color:#64748b}
.portal-brand{display:flex;align-items:center;gap:8px;justify-content:center;margin-bottom:16px;color:#075492;font-weight:800;font-size:19px}
.portal-brand img{width:28px;height:28px;border-radius:7px}
.portal-brand b{color:#086fb8;font-weight:800}
.portal-brand-by{color:#94a3b8;font-weight:600;font-size:13px}
.portal-gantt-axis{display:flex;justify-content:space-between;font-size:11px;color:#94a3b8;margin:0 0 6px 230px}
@media (max-width:640px){.portal-gantt-axis{margin-left:130px}}
.portal-callout{background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af;border-radius:10px;padding:11px 13px;font-size:14px;margin-bottom:14px}
.portal-stack{display:flex;flex-direction:column;gap:12px}
.portal-pm nav button.portal-badge-tab{color:#b45309;font-weight:700}
.portal-pm nav button.portal-badge-tab.on{background:#fef3c7;color:#92400e}
.portal-details{border-top:1px solid #e2e8f0;padding-top:8px}
.portal-details summary{cursor:pointer;font-size:13px;font-weight:600;color:#64748b}
.portal-details textarea{width:100%;margin:8px 0;padding:9px 11px;border:1px solid #cbd5e1;border-radius:9px;font-size:14px;font-family:inherit}
`;
