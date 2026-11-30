/**
 * Customer self-service portal (external customers), served at /customer-portal.
 *
 * Standalone from the staff app: its own token (kept in memory, persisted via the HttpOnly portal
 * refresh cookie at /api/portal), never the staff session. On load it tries /api/portal/refresh; if
 * that fails the visitor sees the login form. ?token=… switches to the set-a-password flow.
 */
import { useCallback, useEffect, useState } from 'react';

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

type Me = { id: string; email: string; name: string | null; account: { id: string; name: string | null } };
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
        {phase === 'in' && me && <PortalHome me={me} onOut={() => { portalToken = null; setMe(null); setPhase('login'); }} />}
      </div>
    </div>
  );
}

function LoginForm({ onIn }: { onIn: (m: Me) => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setErr(null);
    try {
      const r = await pfetch<{ accessToken: string }>('/api/portal/login', { method: 'POST', body: { email, password } });
      portalToken = r.accessToken;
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
      <p className="muted">Sign in to view your invoices and account.</p>
      {err && <div className="portal-err">{err}</div>}
      <label>Email<input type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required /></label>
      <label>Password<input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></label>
      <button className="portal-btn" disabled={busy || !email || !password}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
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

function PortalHome({ me, onOut }: { me: Me; onOut: () => void }) {
  const [invoices, setInvoices] = useState<Invoice[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    pfetch<{ items: Invoice[] }>('/api/portal/invoices').then((r) => setInvoices(r.items)).catch((e) => setErr((e as Error).message));
  }, []);
  const logout = async () => {
    await pfetch('/api/portal/logout', { method: 'POST' }).catch(() => {});
    onOut();
  };
  const outstanding = (invoices ?? []).reduce((s, i) => s + (i.doc_type === 'credit_note' ? 0 : i.balance_due), 0);
  return (
    <div>
      <div className="portal-top">
        <div>
          <h1>{me.account.name ?? 'Your account'}</h1>
          <p className="muted">{me.name ?? me.email}</p>
        </div>
        <button className="portal-link" onClick={() => void logout()}>Sign out</button>
      </div>
      {err && <div className="portal-err">{err}</div>}
      <div className="portal-kpi">
        <div><span>Outstanding</span><b>{money(outstanding)}</b></div>
        <div><span>Invoices</span><b>{invoices?.length ?? '—'}</b></div>
      </div>
      <h2>Invoices</h2>
      {!invoices ? (
        <p className="muted">Loading…</p>
      ) : invoices.length === 0 ? (
        <p className="muted">No invoices yet.</p>
      ) : (
        <table className="portal-table">
          <thead>
            <tr><th>Number</th><th>Date</th><th>Due</th><th>Status</th><th style={{ textAlign: 'right' }}>Total</th><th style={{ textAlign: 'right' }}>Balance</th></tr>
          </thead>
          <tbody>
            {invoices.map((i) => (
              <tr key={i.id}>
                <td>{i.invoice_number ?? '—'}{i.doc_type === 'credit_note' && <span className="portal-tag">credit note</span>}</td>
                <td>{i.invoice_date}</td>
                <td>{i.due_date ?? '—'}</td>
                <td>{STATUS[i.status] ?? i.status}</td>
                <td style={{ textAlign: 'right' }}>{money(i.grand_total, i.currency)}</td>
                <td style={{ textAlign: 'right' }}>{money(i.balance_due, i.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p className="muted portal-foot">Orders, support tickets and document downloads are coming to this portal soon.</p>
    </div>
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
.muted{color:#64748b}
@media (prefers-color-scheme:dark){.portal-wrap{background:#0b1120;color:#e2e8f0}.portal-card{background:#111827;border-color:#1f2937}.portal-kpi>div,.portal-form input{background:#0b1120;border-color:#334155;color:#e2e8f0}.portal-table th{color:#94a3b8}}
`;
