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

  return (
    <div className="portal-wrap">
      <style>{portalCss}</style>
      <div className="portal-brand"><img src="/logo-mark.png" alt="" />Sanchalan<b>OS</b> <span className="portal-brand-by">by HRP AI LLP</span></div>
      {viewAs && (
        <div className="portal-viewas">
          <span>Admin preview — viewing as <b>{viewAs}</b></span>
          <button className="portal-btn sm" onClick={exitViewAs}>Exit view as</button>
        </div>
      )}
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
type Tab = 'projects' | 'invoices' | 'orders' | 'tickets' | 'documents' | 'security';

function PortalHome({ me, onMe, onOut }: { me: Me; onMe: (m: Me) => void; onOut: () => void }) {
  const [tab, setTab] = useState<Tab>('projects');
  const logout = async () => {
    await pfetch('/api/portal/logout', { method: 'POST' }).catch(() => {});
    onOut();
  };
  const TABS: [Tab, string][] = [['projects', 'Projects'], ['invoices', 'Invoices'], ['orders', 'Orders'], ['tickets', 'Support'], ['documents', 'Documents'], ['security', 'Security']];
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

/* ─────────────────────────── client project workspace ─────────────────────────── */

type PProjectRow = { id: string; name: string; project_code: string | null; status: string; start_date: string | null; end_date: string | null; role: string };
type PProject = { id: string; name: string; project_code: string | null; work_key: string | null; status: string; start_date: string | null; end_date: string | null; description: string | null; role: string };
type WItem = { id: string; task_number: number; work_type: string; name: string; status: string; state: string | null; priority: string; assigneeNames: string[]; start_date: string | null; due_date: string | null; progress: number; story_points: number | null; sprint_id: string | null; epic_id: string | null; release_id: string | null; milestone_id: string | null };

const WSTAT: Record<string, string> = { open: 'Open', in_progress: 'In progress', review: 'Review', blocked: 'Blocked', done: 'Done', cancelled: 'Cancelled' };
const WTYPE: Record<string, string> = { epic: 'Epic', story: 'Story', task: 'Task', bug: 'Bug', feature: 'Feature', spike: 'Spike', chore: 'Chore', subtask: 'Subtask' };
const ROLE_LABEL: Record<string, string> = { manager: 'Manager', member: 'Member', viewer: 'Viewer', client_admin: 'Client Admin', client_collaborator: 'Collaborator', client_viewer: 'Viewer' };
const itemKey = (wk: string | null, n: number) => (wk ? `${wk}-${n}` : `#${n}`);

function useObj<T>(path: string) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    pfetch<T>(path).then((r) => on && setData(r)).catch((e) => on && setErr((e as Error).message));
    return () => { on = false; };
  }, [path]);
  return { data, err };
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

type Mod = 'tasks' | 'board' | 'sprints' | 'epics' | 'queries' | 'releases' | 'gantt' | 'milestones' | 'time' | 'team';
const MODS: [Mod, string][] = [['tasks', 'Tasks'], ['board', 'Boards'], ['sprints', 'Backlog & sprints'], ['epics', 'Epics'], ['queries', 'Queries'], ['releases', 'Releases'], ['gantt', 'Gantt'], ['milestones', 'Milestones'], ['time', 'Time'], ['team', 'Team']];

function ProjectView({ id, onBack }: { id: string; onBack: () => void }) {
  const { data: proj, err } = useObj<PProject>(`/api/portal/projects/${id}`);
  const [mod, setMod] = useState<Mod>('tasks');
  const wk = proj?.work_key ?? null;
  return (
    <div>
      <div className="portal-row"><button className="portal-link" onClick={onBack}>← Projects</button></div>
      {err && <div className="portal-err">{err}</div>}
      {!proj ? <p className="muted">Loading…</p> : (
        <>
          <div className="portal-top"><div><h1>{proj.name}</h1><p className="muted">{proj.project_code ?? ''} · {proj.status.replace(/_/g, ' ')} · you are {ROLE_LABEL[proj.role] ?? proj.role}</p></div></div>
          <div className="portal-pm">
            <nav>{MODS.map(([k, l]) => <button key={k} className={mod === k ? 'on' : ''} onClick={() => setMod(k)}>{l}</button>)}</nav>
            <div className="portal-pm-body">
              {mod === 'tasks' && <Tasks id={id} wk={wk} />}
              {mod === 'board' && <Boards id={id} wk={wk} />}
              {mod === 'sprints' && <Sprints id={id} wk={wk} />}
              {mod === 'epics' && <Epics id={id} wk={wk} />}
              {mod === 'queries' && <Queries id={id} />}
              {mod === 'releases' && <Releases id={id} />}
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

function Tasks({ id, wk }: { id: string; wk: string | null }) {
  const { data, err } = useObj<{ items: WItem[] }>(`/api/portal/projects/${id}/tasks`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return <ItemTable items={data.items} wk={wk} empty="No work items yet." />;
}

function Boards({ id, wk }: { id: string; wk: string | null }) {
  const { data, err } = useObj<{ boards: { id: string; name: string; columns: { name: string; states?: string[] }[] }[]; items: WItem[] }>(`/api/portal/projects/${id}/boards`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  if (!data.boards.length) return <p className="muted">No boards configured.</p>;
  const colFor = (cols: { states?: string[] }[], it: WItem) => {
    if (!it.state) return 0;
    const i = cols.findIndex((c) => (c.states ?? []).includes(it.state!));
    return i >= 0 ? i : 0;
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

function Queries({ id }: { id: string }) {
  const { data, err } = useObj<{ items: { id: string; name: string }[] }>(`/api/portal/projects/${id}/queries`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return data.items.length === 0 ? <p className="muted">No shared saved views.</p> : (
    <ul className="portal-list">{data.items.map((q) => <li key={q.id}>{q.name}</li>)}</ul>
  );
}

function Releases({ id }: { id: string }) {
  const { data, err } = useObj<{ items: { id: string; name: string; version: string | null; target_date: string | null; status: string; released_at: string | null; item_count: number }[] }>(`/api/portal/projects/${id}/releases`);
  if (err) return <div className="portal-err">{err}</div>;
  if (!data) return <p className="muted">Loading…</p>;
  return data.items.length === 0 ? <p className="muted">No releases yet.</p> : (
    <table className="portal-table"><thead><tr><th>Release</th><th>Version</th><th>Status</th><th>Target</th><th>Released</th><th>Items</th></tr></thead><tbody>
      {data.items.map((r) => <tr key={r.id}><td>{r.name}</td><td>{r.version ?? '—'}</td><td>{r.status.replace(/_/g, ' ')}</td><td>{r.target_date ?? '—'}</td><td>{r.released_at ?? '—'}</td><td>{r.item_count}</td></tr>)}
    </tbody></table>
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
      {data.items.map((m) => <tr key={m.id}><td>{m.name}</td><td>{m.status === 'done' ? 'Done' : 'Open'}</td><td>{m.start_date ?? '—'}</td><td>{m.due_date ?? '—'}</td><td>{m.task_done}/{m.task_count}</td></tr>)}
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
.portal-wrap{min-height:100vh;background:#f1f5f9;display:flex;align-items:flex-start;justify-content:center;padding:24px 16px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a}
.portal-card{background:#fff;border:1px solid #e2e8f0;border-radius:16px;box-shadow:0 10px 40px rgba(15,23,42,.08);width:min(820px,100%);padding:28px}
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
.portal-viewas{max-width:1000px;margin:0 auto 12px;display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 14px;background:#b45309;color:#fff;border-radius:10px;font-size:14px}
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
@media (max-width:640px){.portal-pm{flex-direction:column}.portal-pm nav{flex-direction:row;flex-wrap:wrap;min-width:0}.portal-gantt-label{flex-basis:120px}}
.muted{color:#64748b}
.portal-brand{display:flex;align-items:center;gap:8px;justify-content:center;margin-bottom:16px;color:#075492;font-weight:800;font-size:19px}
.portal-brand img{width:28px;height:28px;border-radius:7px}
.portal-brand b{color:#086fb8;font-weight:800}
.portal-brand-by{color:#94a3b8;font-weight:600;font-size:13px}
.portal-gantt-axis{display:flex;justify-content:space-between;font-size:11px;color:#94a3b8;margin:0 0 6px 230px}
@media (max-width:640px){.portal-gantt-axis{margin-left:130px}}
`;
