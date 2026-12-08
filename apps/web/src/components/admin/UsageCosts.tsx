/**
 * Settings → Usage & costs: every outside service the platform uses (AI models, email, WhatsApp,
 * Razorpay and bank feeds, GST APIs, Google, Microsoft, Zoom, GitHub, Cloudflare, Neon…) — calls,
 * errors, tokens and other units this month, the cost so far and projected to the month's end, the
 * last months' estimates next to the bills received (from Books), and the price list behind it.
 */
import { useQuery } from '@tanstack/react-query';
import { Fragment, useEffect, useState } from 'react';
import { download, get, put, del } from '../../lib/api';
import { date } from '../../lib/format';
import { Spinner, useToast } from '../ui';
import { Guide } from './ConnectionKeys';

type Json = Record<string, any>;

const inr = (v: number) => `₹${Math.round(v).toLocaleString('en-IN')}`;
const num = (v: number) => (v >= 1e9 ? `${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `${(v / 1e3).toFixed(1)}k` : Math.round(v).toLocaleString('en-IN'));
const bytes = (v: number) => (v >= 1024 ** 3 ? `${(v / 1024 ** 3).toFixed(2)} GB` : `${(v / 1024 ** 2).toFixed(1)} MB`);
const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-IN', { month: 'short', year: '2-digit', timeZone: 'UTC' });
const UNIT_LABEL: Record<string, string> = {
  input_tokens: 'input tokens',
  output_tokens: 'output tokens',
  whatsapp_template: 'template msgs',
  whatsapp_message: 'replies',
  email: 'emails',
  request: 'requests',
  query: 'queries',
  job: 'jobs',
  cron: 'cron runs',
  bank_feed: 'bank feed calls',
  payment_link: 'payment link calls',
  gmail: 'Gmail calls',
  push: 'push',
  call: 'calls',
};
function usageText(units: Record<string, number>) {
  return Object.entries(units)
    .filter(([, v]) => v)
    .map(([k, v]) => (k.endsWith('_bytes') ? `${bytes(v)} ${k === 'db_bytes' ? 'database' : 'stored'}` : `${num(v)} ${UNIT_LABEL[k] ?? k.replace(/_/g, ' ')}`))
    .join(' · ');
}

/** Estimate vs billed per month: two series, side by side, one axis. */
function MonthBars({ rows }: { rows: Json[] }) {
  const data = [...rows].reverse();
  const max = Math.max(1, ...data.flatMap((r) => [r.estimate, r.billed]));
  const W = 640;
  const H = 180;
  const pad = 28;
  const bw = Math.min(26, (W - pad) / data.length / 2 - 6);
  return (
    <figure className="usage-chart" style={{ margin: 0 }}>
      <div className="row small" style={{ gap: 14 }} aria-hidden>
        <span className="row" style={{ gap: 6 }}>
          <i className="usage-key est" /> Estimated from usage
        </span>
        <span className="row" style={{ gap: 6 }}>
          <i className="usage-key bill" /> Bills received
        </span>
      </div>
      <svg viewBox={`0 0 ${W} ${H + 24}`} width="100%" role="img" aria-label="Estimated cost and bills per month">
        {[0.5, 1].map((f) => (
          <g key={f}>
            <line x1={pad} x2={W} y1={H - H * f + 4} y2={H - H * f + 4} className="usage-grid" />
            <text x={0} y={H - H * f + 8} className="usage-axis">
              {num(max * f)}
            </text>
          </g>
        ))}
        <line x1={pad} x2={W} y1={H + 4} y2={H + 4} className="usage-base" />
        {data.map((r, i) => {
          const x = pad + ((W - pad) / data.length) * i + 8;
          const he = (r.estimate / max) * (H - 8);
          const hb = (r.billed / max) * (H - 8);
          return (
            <g key={r.month}>
              <rect x={x} y={H + 4 - he} width={bw} height={Math.max(0, he)} rx={3} className="usage-bar est">
                <title>{`${monthName(r.month)}: estimated ${inr(r.estimate)}`}</title>
              </rect>
              <rect x={x + bw + 2} y={H + 4 - hb} width={bw} height={Math.max(0, hb)} rx={3} className="usage-bar bill">
                <title>{`${monthName(r.month)}: billed ${inr(r.billed)}`}</title>
              </rect>
              <text x={x + bw} y={H + 20} textAnchor="middle" className="usage-axis">
                {monthName(r.month)}
              </text>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

const hours = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} h` : `${Math.round(s / 60)} min`);
const LIVE_UNIT: Record<string, (v: number) => string> = {
  request: (v) => `${num(v)} requests`,
  error: (v) => `${num(v)} errors`,
  subrequest: (v) => `${num(v)} subrequests`,
  compute_seconds: (v) => `${hours(v)} compute`,
  active_seconds: (v) => `${hours(v)} active`,
  stored_bytes: (v) => `${bytes(v)} stored`,
  written_bytes: (v) => `${bytes(v)} written`,
  transfer_bytes: (v) => `${bytes(v)} transferred`,
};

const SOURCE_LABEL: Record<string, string> = { saved: 'saved here', env: 'from a Worker secret', none: 'not set' };

/** Platform admins enter the provider API credentials here; tokens are stored encrypted. */
function LiveCredentials({ onSaved }: { onSaved: () => void }) {
  const toast = useToast();
  const [cfg, setCfg] = useState<Json | null>(null);
  const [form, setForm] = useState({ cloudflareAccountId: '', neonProjectId: '', cloudflareToken: '', neonKey: '' });
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    const c = await get<Json>('/api/admin/costs/live-config').catch(() => null);
    if (c) {
      setCfg(c);
      setForm((f) => ({ ...f, cloudflareAccountId: c.cloudflareAccountId ?? '', neonProjectId: c.neonProjectId ?? '' }));
    }
  };
  useEffect(() => {
    void refresh();
  }, []);
  if (!cfg) return null;
  const tokenPh = (src: string) => (src === 'saved' ? '•••••• saved — leave blank to keep' : src === 'env' ? 'set via Worker secret — leave blank to keep' : 'paste token');
  const save = async () => {
    setBusy(true);
    try {
      const body: Json = { cloudflareAccountId: form.cloudflareAccountId, neonProjectId: form.neonProjectId };
      if (form.cloudflareToken.trim()) body.cloudflareToken = form.cloudflareToken.trim();
      if (form.neonKey.trim()) body.neonKey = form.neonKey.trim();
      await put('/api/admin/costs/live-config', body);
      setForm((f) => ({ ...f, cloudflareToken: '', neonKey: '' }));
      await refresh();
      onSaved();
      toast('Credentials saved');
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const clear = async (which: 'clearCloudflareToken' | 'clearNeonKey') => {
    setBusy(true);
    try {
      await put('/api/admin/costs/live-config', { [which]: true });
      await refresh();
      onSaved();
      toast('Token cleared');
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="panel" style={{ padding: 10, marginTop: 10 }}>
      <summary>
        <b>Credentials</b>{' '}
        <span className="small muted">— Cloudflare token {SOURCE_LABEL[cfg.cloudflareTokenSource as string] ?? cfg.cloudflareTokenSource} · Neon key {SOURCE_LABEL[cfg.neonKeySource as string] ?? cfg.neonKeySource}</span>
      </summary>
      {!cfg.canStore && <p className="notice" style={{ marginTop: 10 }}>DATA_ENCRYPTION_KEY isn’t set on this deployment, so tokens can’t be stored here. Set the Worker secrets instead.</p>}
      <div className="stack" style={{ gap: 12, marginTop: 10 }}>
        <div>
          <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>Cloudflare (Workers)</div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: '1 1 220px' }}>
              Account ID
              <input value={form.cloudflareAccountId} onChange={(e) => setForm({ ...form, cloudflareAccountId: e.target.value })} placeholder="32-char account id" />
            </label>
            <label className="field" style={{ flex: '1 1 260px' }}>
              API token <span className="muted small">(Account Analytics: Read)</span>
              <input type="password" autoComplete="off" value={form.cloudflareToken} disabled={!cfg.canStore} onChange={(e) => setForm({ ...form, cloudflareToken: e.target.value })} placeholder={tokenPh(cfg.cloudflareTokenSource as string)} />
            </label>
          </div>
          {cfg.cloudflareTokenSource === 'saved' && (
            <button className="btn ghost sm" disabled={busy} onClick={() => clear('clearCloudflareToken')} style={{ marginTop: 4 }}>
              Remove saved token
            </button>
          )}
        </div>
        <div>
          <div className="small" style={{ fontWeight: 600, marginBottom: 4 }}>Neon (Postgres)</div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <label className="field" style={{ flex: '1 1 220px' }}>
              Project ID
              <input value={form.neonProjectId} onChange={(e) => setForm({ ...form, neonProjectId: e.target.value })} placeholder="e.g. cool-frog-12345678" />
            </label>
            <label className="field" style={{ flex: '1 1 260px' }}>
              API key
              <input type="password" autoComplete="off" value={form.neonKey} disabled={!cfg.canStore} onChange={(e) => setForm({ ...form, neonKey: e.target.value })} placeholder={tokenPh(cfg.neonKeySource as string)} />
            </label>
          </div>
          {cfg.neonKeySource === 'saved' && (
            <button className="btn ghost sm" disabled={busy} onClick={() => clear('clearNeonKey')} style={{ marginTop: 4 }}>
              Remove saved key
            </button>
          )}
        </div>
        <div>
          <button className="btn primary sm" disabled={busy} onClick={save}>
            {busy ? 'Saving…' : 'Save credentials'}
          </button>
          <p className="small muted" style={{ margin: '6px 0 0' }}>Tokens are stored encrypted and never shown again. Credentials saved here take precedence over Worker secrets. Read-only scopes are enough.</p>
        </div>
      </div>
    </details>
  );
}

/** Actual usage pulled live from Cloudflare / Neon, on demand. Platform admins only. */
function LiveBilling() {
  const [state, setState] = useState<{ loading: boolean; data?: Json; err?: string }>({ loading: false });
  const load = async () => {
    setState({ loading: true });
    try {
      setState({ loading: false, data: await get<Json>('/api/admin/costs/live') });
    } catch (e) {
      setState({ loading: false, err: (e as Error).message });
    }
  };
  return (
    <section className="panel" style={{ padding: 12 }}>
      <div className="spread" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div>
          <h3 style={{ margin: 0 }}>Live billing from providers</h3>
          <p className="small muted" style={{ margin: '4px 0 0', maxWidth: 640 }}>
            The actual usage Cloudflare and Neon report for this month, read straight from their APIs (read-only). Enter an API token per provider below (or set it as a Worker secret); without one, the estimate above still stands.
          </p>
        </div>
        <button className="btn sm" disabled={state.loading} onClick={load}>
          {state.loading ? 'Fetching…' : state.data ? 'Refresh' : 'Fetch live usage'}
        </button>
      </div>
      <LiveCredentials onSaved={() => setState({ loading: false })} />
      {state.err && <p className="notice" style={{ marginTop: 10 }}>{state.err}</p>}
      {state.data && (
        <div className="stack" style={{ marginTop: 10, gap: 10 }}>
          {(state.data.providers as Json[]).map((p) => (
            <div key={p.vendor} className="panel" style={{ padding: 10 }}>
              <div className="spread" style={{ gap: 8 }}>
                <b>{p.label}</b>
                <span className="row" style={{ gap: 8 }}>
                  {p.cost && <b style={{ fontSize: '1.05em' }}>≈ {inr((p.cost as Json).inr)}</b>}
                  {p.error ? <span className="chip bad">error</span> : p.configured ? <span className="chip ok">live</span> : <span className="chip">not set up</span>}
                </span>
              </div>
              {p.error ? (
                <p className="small" style={{ margin: '6px 0 0', color: 'var(--bad)' }}>{p.error}</p>
              ) : p.usage && Object.keys(p.usage).length ? (
                <div className="small" style={{ marginTop: 6 }}>
                  {Object.entries(p.usage as Record<string, number>)
                    .filter(([, v]) => v)
                    .map(([k, v]) => (LIVE_UNIT[k] ? LIVE_UNIT[k]!(v) : `${num(v)} ${k.replace(/_/g, ' ')}`))
                    .join(' · ') || '—'}
                </div>
              ) : null}
              {p.cost && (
                <p className="small muted" style={{ margin: '4px 0 0' }}>
                  plan {inr((p.cost as Json).planFeeInr)} + metered {inr((p.cost as Json).meteredInr)}
                  {(p.cost as Json).hint ? ` · ${(p.cost as Json).hint}` : ''}
                </p>
              )}
              {p.note && <p className="small muted" style={{ margin: '6px 0 0' }}>{p.note}</p>}
            </div>
          ))}
          {(() => {
            const total = (state.data!.providers as Json[]).reduce((t, p) => t + Number((p.cost as Json)?.inr ?? 0), 0);
            return total > 0 ? (
              <div className="spread" style={{ padding: '2px 2px 0', fontWeight: 600 }}>
                <span>Total this period (priced from your list)</span>
                <span>≈ {inr(total)}</span>
              </div>
            ) : null;
          })()}
          <p className="small muted" style={{ margin: 0 }}>
            Cost = plan fee + metered usage, priced with your price list below (compute-hours and transfer aren’t in the list, so they aren’t costed). As of {new Date(state.data.fetchedAt as string).toLocaleString('en-IN')}.
          </p>
        </div>
      )}
    </section>
  );
}

function Tile({ l, v, sub }: { l: string; v: string; sub?: string }) {
  return (
    <div className="panel" style={{ padding: 12 }}>
      <div className="small muted">{l}</div>
      <div style={{ fontSize: 24, fontWeight: 700 }}>{v}</div>
      {sub && <div className="small muted">{sub}</div>}
    </div>
  );
}

function PriceList({ prices, onSaved }: { prices: Json; onSaved: () => void }) {
  const [p, setP] = useState<Json>(() => JSON.parse(JSON.stringify(prices)));
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const set = (path: (string | number)[], v: unknown) => {
    const n = JSON.parse(JSON.stringify(p));
    let o = n;
    for (const k of path.slice(0, -1)) o = o[k];
    o[path[path.length - 1]!] = v;
    setP(n);
  };
  const save = async (reset = false) => {
    setBusy(true);
    try {
      if (reset) await del('/api/admin/costs/prices');
      else await put('/api/admin/costs/prices', p);
      toast(reset ? 'Back to the default prices' : 'Price list saved');
      onSaved();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="panel" style={{ padding: 12 }}>
      <summary>
        <b>Price list</b> <span className="small muted">— plan fees and unit prices behind the estimates. Set your plans (e.g. Neon Launch $19, GitHub Team) and the rates on your invoices.</span>
      </summary>
      <label className="field" style={{ maxWidth: 220, marginTop: 10 }}>
        ₹ per US$
        <input inputMode="decimal" value={p.usdInr} onChange={(e) => set(['usdInr'], Number(e.target.value) || 0)} />
      </label>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Service</th>
              <th>Currency</th>
              <th className="num">Plan / month</th>
              <th>Unit prices (price per N units, free units a month)</th>
            </tr>
          </thead>
          <tbody>
            {Object.entries(p.services as Record<string, Json>).map(([k, s]) => (
              <tr key={k}>
                <td>
                  {s.label}
                  <div className="small muted">{s.group}</div>
                </td>
                <td>
                  <select value={s.currency} onChange={(e) => set(['services', k, 'currency'], e.target.value)} style={{ width: 'auto' }}>
                    <option>USD</option>
                    <option>INR</option>
                  </select>
                </td>
                <td style={{ width: 110 }}>
                  <input inputMode="decimal" value={s.monthly} onChange={(e) => set(['services', k, 'monthly'], Number(e.target.value) || 0)} aria-label="Monthly plan" />
                </td>
                <td>
                  {Object.entries(s.units as Record<string, Json>).map(([u, x]) => (
                    <div key={u} className="row small" style={{ gap: 4, marginBottom: 4, flexWrap: 'wrap' }}>
                      <span style={{ minWidth: 120 }}>{x.label}</span>
                      <input inputMode="decimal" value={x.price} onChange={(e) => set(['services', k, 'units', u, 'price'], Number(e.target.value) || 0)} style={{ width: 80 }} aria-label={`${x.label} price`} />
                      <span className="muted">per</span>
                      <input inputMode="decimal" value={x.per} onChange={(e) => set(['services', k, 'units', u, 'per'], Number(e.target.value) || 1)} style={{ width: 100 }} aria-label={`${x.label} per`} />
                      <span className="muted">free</span>
                      <input inputMode="decimal" value={x.free ?? 0} onChange={(e) => set(['services', k, 'units', u, 'free'], Number(e.target.value) || 0)} style={{ width: 100 }} aria-label={`${x.label} free`} />
                    </div>
                  ))}
                  {!Object.keys(s.units).length && <span className="small muted">Calls are counted; billed by plan only</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="row">
        <button className="btn primary" disabled={busy} onClick={() => save()}>
          Save prices
        </button>
        <button className="btn ghost" disabled={busy} onClick={() => save(true)}>
          Reset to defaults
        </button>
      </div>
    </details>
  );
}

export function UsageCostsTab() {
  const [scope, setScope] = useState<'workspace' | 'platform'>('workspace');
  const [months, setMonths] = useState(6);
  const [openSvc, setOpenSvc] = useState<string | null>(null);
  const toast = useToast();
  const { data, refetch, error } = useQuery({ queryKey: ['usage-costs', scope, months], queryFn: () => get<Json>(`/api/admin/costs?scope=${scope}&months=${months}`), retry: false });
  if (error) return <p className="notice">{(error as Error).message}</p>;
  if (!data) return <Spinner />;
  const t = data.totals;
  const groups = new Map<string, Json[]>();
  for (const s of data.services as Json[]) groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
  const prev = (data.months as string[])[1];
  return (
    <div className="stack">
      <Guide id="usage_costs" />
      <div className="spread" style={{ flexWrap: 'wrap', gap: 8 }}>
        <p className="muted small" style={{ margin: 0, maxWidth: 720 }}>
          Every call to an outside service, every request and database query, AI tokens and stored files — counted as they happen. Costs are estimates from the price list; bills are the suppliers' invoices recorded in Books (receipts read from your mail).
        </p>
        <div className="row" style={{ gap: 6 }}>
          {data.platformAdmin && (
            <select value={scope} onChange={(e) => setScope(e.target.value as 'workspace' | 'platform')} aria-label="Scope" style={{ width: 'auto' }}>
              <option value="workspace">This workspace</option>
              <option value="platform">Whole platform</option>
            </select>
          )}
          <select value={months} onChange={(e) => setMonths(Number(e.target.value))} aria-label="Months" style={{ width: 'auto' }}>
            {[3, 6, 12, 24].map((m) => (
              <option key={m} value={m}>
                Last {m} months
              </option>
            ))}
          </select>
          <button
            className="btn sm"
            onClick={() => download(`/api/admin/costs/export.csv?scope=${scope}&months=${months}`, `usage-${scope}.csv`).catch((e) => toast((e as Error).message, true))}
          >
            Export CSV
          </button>
        </div>
      </div>

      <div className="grid-tiles" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12 }}>
        <Tile l={`This month so far (day ${data.dayOfMonth} of ${data.daysInMonth})`} v={inr(t.thisMonth)} sub="estimated" />
        <Tile l="Projected for the month" v={inr(t.projected)} sub="plan fees + usage at this pace" />
        <Tile l={`Billed last month${prev ? ` (${monthName(prev)})` : ''}`} v={inr(t.lastMonthBilled)} sub={`estimate was ${inr(t.lastMonthEstimate)}`} />
        <Tile l="Outside calls this month" v={num(t.callsThisMonth)} sub={t.errorsThisMonth ? `${num(t.errorsThisMonth)} failed` : 'none failed'} />
      </div>

      <section className="panel" style={{ padding: 12 }}>
        <h3 style={{ marginTop: 0 }}>Cost by month</h3>
        <MonthBars rows={data.byMonth} />
      </section>

      <section className="panel" style={{ padding: 12 }}>
        <h3 style={{ marginTop: 0 }}>Services this month</h3>
        <div className="table-wrap">
          <table className="data">
            <thead>
              <tr>
                <th>Service</th>
                <th className="num">Calls</th>
                <th className="num">Failed</th>
                <th>Usage</th>
                <th className="num">Cost so far</th>
                <th className="num">Projected</th>
                {prev && <th className="num">{monthName(prev)}</th>}
              </tr>
            </thead>
            <tbody>
              {[...groups].map(([g, list]) => (
                <Fragment key={g}>
                  <tr>
                    <td colSpan={prev ? 7 : 6} className="small muted" style={{ fontWeight: 600, paddingTop: 12 }}>
                      {g}
                    </td>
                  </tr>
                  {list.map((s) => {
                    const m = s.thisMonth ?? { calls: 0, errors: 0, units: {}, cost: 0 };
                    const expanded = openSvc === s.key;
                    const history = (data.months as string[]).filter((mo) => s.months[mo]);
                    return (
                      <Fragment key={s.key}>
                        <tr className="click" onClick={() => setOpenSvc(expanded ? null : s.key)} title="See this service month by month">
                          <td>
                            <span className="disc" aria-hidden>{expanded ? '▾' : '▸'}</span> {s.label}
                          </td>
                          <td className="num">{num(m.calls)}</td>
                          <td className="num">{m.errors ? <span className="chip bad">{num(m.errors)}</span> : '—'}</td>
                          <td className="small">{usageText(m.units) || '—'}</td>
                          <td className="num">{inr(m.cost)}{s.ownKey && <span className="small muted" title="Billed directly to you by the provider; estimated from your token usage at the prices in this list"> est.</span>}</td>
                          <td className="num">{inr(s.projected)}</td>
                          {prev && <td className="num muted">{s.months[prev] ? inr(s.months[prev].cost) : '—'}</td>}
                        </tr>
                        {expanded && (
                          <tr className="sub-row">
                            <td colSpan={prev ? 7 : 6}>
                              <div className="usage-breakdown">
                                <table className="data compact">
                                  <thead>
                                    <tr>
                                      <th>Month</th>
                                      <th className="num">Calls</th>
                                      <th className="num">Failed</th>
                                      <th>Usage</th>
                                      <th className="num">Cost</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {history.length ? (
                                      history.map((mo) => {
                                        const x = s.months[mo];
                                        return (
                                          <tr key={mo}>
                                            <td>{monthName(mo)}</td>
                                            <td className="num">{num(x.calls)}</td>
                                            <td className="num">{x.errors ? num(x.errors) : '—'}</td>
                                            <td className="small">{usageText(x.units) || '—'}</td>
                                            <td className="num">{inr(x.cost)}</td>
                                          </tr>
                                        );
                                      })
                                    ) : (
                                      <tr>
                                        <td colSpan={5} className="muted small">Nothing counted for this service yet.</td>
                                      </tr>
                                    )}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </Fragment>
              ))}
              {!(data.services as Json[]).length && (
                <tr>
                  <td colSpan={7} className="muted small">
                    Nothing counted yet: usage is counted from now on.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel" style={{ padding: 12 }}>
        <h3 style={{ marginTop: 0 }}>Bills from these services</h3>
        {!(data.bills as Json[]).length ? (
          <p className="small muted" style={{ margin: 0 }}>
            No bills yet from GitHub, Cloudflare, Neon, OpenAI, Google, Meta, Razorpay… Receipts that arrive by mail become bills in Books (Settings → Mail intake), and show here by month.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Supplier</th>
                  <th>Service</th>
                  <th>Bill</th>
                  <th className="num">Amount</th>
                  <th className="num">In ₹</th>
                </tr>
              </thead>
              <tbody>
                {(data.bills as Json[]).map((b) => (
                  <tr key={b.id}>
                    <td>{date(b.bill_date)}</td>
                    <td>{b.vendor}</td>
                    <td className="small">{b.service}</td>
                    <td className="small">{b.vendor_ref ?? b.bill_number ?? ''}</td>
                    <td className="num">
                      {b.currency} {Number(b.total).toLocaleString('en-IN')}
                    </td>
                    <td className="num">{inr(b.inr)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {scope === 'platform' && (data.workspaces as Json[]).length > 0 && (
        <section className="panel" style={{ padding: 12 }}>
          <h3 style={{ marginTop: 0 }}>Workspaces this month</h3>
          <table className="data">
            <thead>
              <tr>
                <th>Workspace</th>
                <th className="num">Outside calls</th>
                <th className="num">AI tokens</th>
                <th className="num">Requests</th>
              </tr>
            </thead>
            <tbody>
              {(data.workspaces as Json[]).map((w) => (
                <tr key={w.tenant_key}>
                  <td>{w.name ?? (w.tenant_key.startsWith('00000000') ? 'Platform (background work)' : w.tenant_key)}</td>
                  <td className="num">{num(w.calls ?? 0)}</td>
                  <td className="num">{num(w.tokens ?? 0)}</td>
                  <td className="num">{num(w.requests ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {data.platformAdmin && <LiveBilling />}

      {data.platformAdmin && <PriceList key={JSON.stringify(data.prices)} prices={data.prices} onSaved={() => refetch()} />}
    </div>
  );
}
