/**
 * A project's billing: the accounts module's billing, for this project only — its invoices (and its
 * milestones' invoices), receipts with the TDS the customer kept, vendor bills booked to it and what
 * was paid on them, GST out and in, the bank lines the accounts desk matched to them (applied by
 * itself when sure), and approved time and expenses not yet billed. The same invoices, payments,
 * bills and vendor payments as in Billing and Books.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { del, get, post, put } from '../../lib/api';
import { date, money2 } from '../../lib/format';
import { PaymentModal } from '../ops/BillingPanels';
import { Empty, Modal, Spinner, useToast } from '../ui';

type Json = Record<string, any>;
type Section = 'overview' | 'invoices' | 'receipts' | 'bills' | 'bank' | 'unbilled';

const INV_STATUS: Record<string, string> = { draft: '', issued: 'info', sent: 'info', partially_paid: 'warn', paid: 'good', overdue: 'bad', cancelled: '', void: '' };
const MODE: Record<string, string> = { bank_transfer: 'Bank transfer', neft: 'NEFT', rtgs: 'RTGS', imps: 'IMPS', upi: 'UPI', cheque: 'Cheque', cash: 'Cash', card: 'Card', gateway: 'Payment gateway', other: 'Other' };
const AUTONOMY: Record<string, string> = {
  suggest: 'Bank lines are matched and wait for a person to approve.',
  auto_sure: 'Sure matches from the bank (amount, party and reference agree) are applied by themselves; the rest wait here.',
  auto_all: 'Every match above the desk’s confidence is applied by itself.',
};

export function ProjectBilling({ id, unbilled }: { id: string; unbilled: ReactNode }) {
  const key = ['project', id, 'billing'];
  const { data, refetch } = useQuery({ queryKey: key, queryFn: () => get<Json>(`/api/v1/projects/${id}/billing`) });
  const [sec, setSec] = useState<Section>('overview');
  const [pay, setPay] = useState<Json | null>(null);
  const [newBill, setNewBill] = useState(false);
  const [reminding, setReminding] = useState<string | null>(null);
  const nav = useNavigate();
  const toast = useToast();
  const qc = useQueryClient();
  if (!data) return <Spinner />;
  const s = data.sales as Json;
  const pu = data.purchases as Json;
  const g = data.gst as Json;
  const pending = (data.bank as Json[]).filter((b) => b.status === 'pending');
  const newInvoice = async () => {
    try {
      const r = await post<Json>(`/api/v1/projects/${id}/billing/new`, { kind: 'invoice' });
      nav(`/o/invoice/${r.id}`);
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const refresh = () => {
    refetch();
    qc.invalidateQueries({ queryKey: ['project', id] });
  };
  const sendReminder = async (inv: Json) => {
    setReminding(inv.id);
    try {
      const r = await post<{ email: boolean; whatsapp: boolean }>(`/api/v1/invoices/${inv.id}/remind`, {});
      const via = [r.email ? 'email' : null, r.whatsapp ? 'WhatsApp' : null].filter(Boolean).join(' & ');
      toast(`Reminder sent${via ? ` by ${via}` : ''}`);
      refresh();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setReminding(null);
    }
  };
  const tabs: [Section, string, number | null][] = [
    ['overview', 'Overview', null],
    ['invoices', 'Invoices', (data.invoices as Json[]).length],
    ['receipts', 'Payments received', (data.receipts as Json[]).length],
    ['bills', 'Bills & payments made', (data.bills as Json[]).length],
    ['bank', 'Bank matches', pending.length || null],
    ['unbilled', 'Unbilled time & expenses', null],
  ];
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {tabs.map(([k, l, n]) => (
            <button key={k} type="button" className={`chip-btn ${sec === k ? 'on' : ''}`} onClick={() => setSec(k)}>
              {l}
              {n ? ` ${n}` : ''}
            </button>
          ))}
        </div>
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm primary" onClick={newInvoice} disabled={!data.project.accountId} title={data.project.accountId ? 'A draft invoice for the project’s customer, booked to the project' : 'Set the project’s customer first (Edit details)'}>
            + New invoice
          </button>
          <button className="btn sm" onClick={() => setNewBill(true)}>
            + New bill
          </button>
        </div>
      </div>

      {sec === 'overview' && (
        <>
          <div className="kpis" style={{ margin: 0 }}>
            <Kpi l="Invoiced (before GST)" v={s.taxable} sub={`${s.invoices} invoice${s.invoices === 1 ? '' : 's'}${s.drafts ? ` · ${s.drafts} draft` : ''} · with GST ${money2(s.total)}`} />
            <Kpi l="Received" v={s.received} sub={s.tds || s.gstTds ? `incl. TDS ${money2(s.tds)}${s.gstTds ? ` · GST TDS ${money2(s.gstTds)}` : ''} kept by the customer` : undefined} />
            <Kpi l="Outstanding" v={s.outstanding} tone={s.overdue > 0 ? 'bad' : undefined} sub={s.overdue > 0 ? `${money2(s.overdue)} overdue` : 'nothing overdue'} />
            <Kpi l="Bills (before GST)" v={pu.taxable} sub={`${pu.bills} bill${pu.bills === 1 ? '' : 's'} · paid ${money2(pu.paid)} · to pay ${money2(pu.payable)}`} />
          </div>
          <AutoBillPanel id={id} />
          <section className="panel">
            <div className="panel-head">
              <h2>GST on this project</h2>
              <Link className="btn sm ghost" to="/billing">
                GST returns →
              </Link>
            </div>
            <table className="data">
              <tbody>
                <tr>
                  <td>Output GST on invoices</td>
                  <td className="small muted">CGST {money2(s.cgst)} · SGST {money2(s.sgst)} · IGST {money2(s.igst)}</td>
                  <td className="num">{money2(g.output)}</td>
                </tr>
                <tr>
                  <td>Input tax credit on bills</td>
                  <td className="small muted">eligible GST on vendor bills booked to the project{pu.gst !== pu.itc ? ` (of ${money2(pu.gst)} charged)` : ''}</td>
                  <td className="num">− {money2(g.input)}</td>
                </tr>
                {g.gstTdsCredit > 0 && (
                  <tr>
                    <td>GST TDS credit</td>
                    <td className="small muted">deposited by the government buyer (section 51) — claimed in the GST cash ledger</td>
                    <td className="num">− {money2(g.gstTdsCredit)}</td>
                  </tr>
                )}
                <tr>
                  <td>
                    <b>Net GST from this project</b>
                  </td>
                  <td className="small muted">indicative — the return is filed for the whole GSTIN</td>
                  <td className="num">
                    <b>{money2(g.net)}</b>
                  </td>
                </tr>
                {s.tds > 0 && (
                  <tr>
                    <td>Income-tax TDS deducted by the customer</td>
                    <td className="small muted">claimed against advance tax once it shows in Form 26AS</td>
                    <td className="num">{money2(s.tds)}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>
          <BankNote data={data} onChanged={refresh} open={() => setSec('bank')} />
        </>
      )}

      {sec === 'invoices' &&
        (!(data.invoices as Json[]).length ? (
          <Empty title="No invoices yet">Raise one here, from a milestone (Milestones), or from approved time (Unbilled time & expenses).</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Date</th>
                  <th>Due</th>
                  <th className="num">Before GST</th>
                  <th className="num">GST</th>
                  <th className="num">Total</th>
                  <th className="num">Balance</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(data.invoices as Json[]).map((i) => {
                  const overdue = i.due_date && i.due_date < data.today && Number(i.balance) > 0.5 && !['draft', 'cancelled'].includes(i.status);
                  return (
                    <tr key={i.id}>
                      <td>
                        <Link to={`/o/invoice/${i.id}`}>{i.invoice_number ?? 'Draft'}</Link>
                        {i.doc_type === 'credit_note' && <span className="chip" style={{ marginLeft: 6 }}>credit note</span>}
                        <div className="small muted">{[i.customer, i.milestone ? `milestone: ${i.milestone}` : null, i.e_invoiced ? 'e-invoice' : null].filter(Boolean).join(' · ')}</div>
                      </td>
                      <td>{i.invoice_date ? date(i.invoice_date) : '—'}</td>
                      <td className={overdue ? 'bad-text' : ''}>{i.due_date ? date(i.due_date) : '—'}</td>
                      <td className="num">{money2(i.taxable, String(i.currency ?? 'INR'))}</td>
                      <td className="num" title={`CGST ${money2(i.cgst, String(i.currency ?? 'INR'))} · SGST ${money2(i.sgst, String(i.currency ?? 'INR'))} · IGST ${money2(i.igst, String(i.currency ?? 'INR'))}`}>
                        {money2(i.tax, String(i.currency ?? 'INR'))}
                      </td>
                      <td className="num">{money2(i.total, String(i.currency ?? 'INR'))}</td>
                      <td className="num">{Number(i.balance) > 0.5 ? <b>{money2(i.balance, String(i.currency ?? 'INR'))}</b> : '—'}</td>
                      <td>
                        <span className={`chip ${overdue ? 'bad' : (INV_STATUS[i.status] ?? '')}`}>{overdue ? 'overdue' : String(i.status).replace('_', ' ')}</span>
                        {Number(i.balance) > 0.5 && !['draft', 'cancelled'].includes(i.status) && i.doc_type !== 'credit_note' && (
                          <div className="small muted" style={{ marginTop: 2 }}>{i.last_reminder_on ? `reminded ${date(i.last_reminder_on)}` : 'no reminder sent'}</div>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {Number(i.balance) > 0.5 && !['draft', 'cancelled'].includes(i.status) && i.doc_type !== 'credit_note' && (
                          <>
                            <button className="btn sm ghost" disabled={reminding === i.id} onClick={() => sendReminder(i)} title={i.last_reminder_on ? `Last reminded ${date(i.last_reminder_on)}` : 'Email / WhatsApp the invoice to the customer'}>
                              {reminding === i.id ? 'Sending…' : 'Send reminder'}
                            </button>{' '}
                            <button className="btn sm" onClick={() => setPay(i)}>
                              Record payment
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}

      {sec === 'receipts' &&
        (!(data.receipts as Json[]).length ? (
          <Empty title="No payments received yet">Record one on an invoice, or let the accounts desk find it in the bank statement.</Empty>
        ) : (
          <div className="table-wrap">
            <table className="data">
              <thead>
                <tr>
                  <th>Receipt</th>
                  <th>Date</th>
                  <th>How</th>
                  <th>Against</th>
                  <th className="num">Settles</th>
                  <th className="num">TDS kept</th>
                  <th className="num">GST TDS</th>
                  <th className="num">For this project</th>
                </tr>
              </thead>
              <tbody>
                {(data.receipts as Json[]).map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link to={`/o/payment/${p.id}`}>{p.payment_number ?? 'Receipt'}</Link>
                      {p.from_bank && (
                        <span className="chip info" style={{ marginLeft: 6 }} title="Found in the bank statement by the accounts desk">
                          from the bank
                        </span>
                      )}
                      {p.reference && <div className="small muted">{p.reference}</div>}
                    </td>
                    <td>{date(p.date)}</td>
                    <td className="small">{MODE[p.mode] ?? p.mode ?? '—'}</td>
                    <td className="small">{p.invoices}</td>
                    <td className="num">{money2(p.amount)}</td>
                    <td className="num">{p.tds ? money2(p.tds) : '—'}</td>
                    <td className="num">{p.gst_tds ? money2(p.gst_tds) : '—'}</td>
                    <td className="num">{money2(p.to_project)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}

      {sec === 'bills' && (
        <>
          {!(data.bills as Json[]).length ? (
            <Empty title="No bills booked to this project">Add one here, or put a bill (or some of its lines) on the project in Books — Match & reconcile suggests them.</Empty>
          ) : (
            <div className="table-wrap">
              <table className="data">
                <thead>
                  <tr>
                    <th>Bill</th>
                    <th>Date</th>
                    <th className="num">Before GST</th>
                    <th className="num">GST</th>
                    <th className="num">Paid</th>
                    <th className="num">To pay</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.bills as Json[]).map((b) => (
                    <tr key={b.id}>
                      <td>
                        <Link to={`/o/bill/${b.id}`}>{b.number ?? 'Draft bill'}</Link>
                        <div className="small muted">
                          {[b.vendor, b.whole ? null : 'some lines on this project', b.itc_eligible === false ? 'no input credit' : null, b.reverse_charge ? 'reverse charge' : null].filter(Boolean).join(' · ')}
                        </div>
                      </td>
                      <td>{b.date ? date(b.date) : '—'}</td>
                      <td className="num">{money2(b.taxable ?? 0)}</td>
                      <td className="num">{money2(Number(b.cgst ?? 0) + Number(b.sgst ?? 0) + Number(b.igst ?? 0))}</td>
                      <td className="num">{b.whole ? money2(b.paid) : '—'}</td>
                      <td className="num">{b.whole && Number(b.balance) > 0.5 ? <b>{money2(b.balance)}</b> : '—'}</td>
                      <td>
                        <span className={`chip ${b.status === 'paid' ? 'good' : b.status === 'draft' ? '' : Number(b.balance) > 0.5 ? 'warn' : ''}`}>{String(b.status).replace('_', ' ')}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <h3 style={{ margin: '8px 0 0' }}>Payments made</h3>
          {!(data.paymentsOut as Json[]).length ? (
            <p className="small muted" style={{ margin: 0 }}>None yet. Pay a bill from its page, or let the accounts desk find the payment in the bank statement.</p>
          ) : (
            <table className="data">
              <thead>
                <tr>
                  <th>Payment</th>
                  <th>Date</th>
                  <th>To</th>
                  <th>For</th>
                  <th className="num">For this project</th>
                </tr>
              </thead>
              <tbody>
                {(data.paymentsOut as Json[]).map((p) => (
                  <tr key={p.id}>
                    <td>
                      <Link to={`/o/vendor_payment/${p.id}`}>{p.payment_number ?? 'Payment'}</Link>
                      {p.from_bank && (
                        <span className="chip info" style={{ marginLeft: 6 }}>
                          from the bank
                        </span>
                      )}
                    </td>
                    <td>{date(p.date)}</td>
                    <td>{p.vendor}</td>
                    <td className="small">{p.bills}</td>
                    <td className="num">{money2(p.to_project)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}

      {sec === 'bank' && <BankMatches data={data} onChanged={refresh} />}
      {sec === 'unbilled' && unbilled}

      {pay && (
        <PaymentModal
          accountId={pay.account_id}
          invoice={{ id: pay.id, invoice_number: pay.invoice_number, balance_due: pay.balance, taxable_total: pay.taxable }}
          onClose={() => setPay(null)}
          onDone={() => (setPay(null), refresh())}
        />
      )}
      {newBill && <NewBill projectId={id} onClose={() => setNewBill(false)} onMade={(bid) => nav(`/o/bill/${bid}`)} />}
    </div>
  );
}

function Kpi({ l, v, sub, tone }: { l: string; v: number; sub?: string; tone?: string }) {
  return (
    <div className="panel kpi">
      <div className="l">{l}</div>
      <div className={`v ${tone === 'bad' || v < 0 ? 'tone-bad' : ''}`}>{money2(v)}</div>
      {sub && <div className="small muted">{sub}</div>}
    </div>
  );
}

/** How bank lines reach the project's invoices and bills, and what waits for a person. */
function BankNote({ data, onChanged, open }: { data: Json; onChanged: () => void; open: () => void }) {
  const d = data.desk as Json;
  const pending = (data.bank as Json[]).filter((b) => b.status === 'pending');
  const applied = (data.bank as Json[]).filter((b) => b.status === 'applied');
  if (!d.booksOn) return <p className="small muted">Switch on Books (Settings) to have payments found in the bank statement and invoices and bills marked paid by themselves.</p>;
  return (
    <section className="callout">
      <b>From the bank statement</b>
      <p className="small muted" style={{ margin: '4px 0' }}>
        {d.canDecide ? AUTONOMY[d.autonomy] ?? '' : 'The accounts desk matches bank lines to these invoices and bills.'} {applied.length ? `${applied.length} bank line${applied.length === 1 ? '' : 's'} applied to this project.` : ''}
      </p>
      {pending.length > 0 && (
        <button className="btn sm primary" onClick={open}>
          {pending.length} waiting for approval
        </button>
      )}
      {d.canDecide && <AutonomySwitch autonomy={d.autonomy} onChanged={onChanged} />}
    </section>
  );
}

function AutonomySwitch({ autonomy, onChanged }: { autonomy: string; onChanged: () => void }) {
  const toast = useToast();
  return (
    <label className="row small" style={{ gap: 6, marginTop: 6 }}>
      <input
        type="checkbox"
        checked={autonomy !== 'suggest'}
        onChange={async (e) => {
          try {
            await put('/api/v1/books/desk/settings', { autonomy: e.target.checked ? 'auto_sure' : 'suggest' });
            toast(e.target.checked ? 'Sure bank matches will be applied by themselves' : 'Every bank match waits for approval');
            onChanged();
          } catch (err) {
            toast((err as Error).message, true);
          }
        }}
      />
      Mark invoices and bills paid by themselves when the bank line surely matches (for the whole company)
    </label>
  );
}

function BankMatches({ data, onChanged }: { data: Json; onChanged: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const d = data.desk as Json;
  const rows = data.bank as Json[];
  const decide = async (pid: string, decision: 'approve' | 'reject') => {
    setBusy(pid);
    try {
      await post(`/api/v1/books/desk/proposals/${pid}`, { decision });
      toast(decision === 'approve' ? 'Applied: the payment is recorded and the document marked paid' : 'Set aside');
      onChanged();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(null);
    }
  };
  const look = async () => {
    setBusy('run');
    try {
      await post('/api/v1/books/desk/run', { agents: ['bookkeeper'] });
      toast('Looked at the new bank lines');
      onChanged();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <p className="small muted" style={{ margin: 0 }}>
          Bank lines the accounts desk tied to this project’s invoices and bills. Approving one records the receipt or payment against the document, marks it paid (or part paid) and posts it to the books — GST and TDS included.
        </p>
        {d.canDecide && (
          <button className="btn sm" disabled={busy === 'run'} onClick={look}>
            {busy === 'run' ? 'Looking…' : 'Look at new bank lines now'}
          </button>
        )}
      </div>
      {d.canDecide && <AutonomySwitch autonomy={d.autonomy} onChanged={onChanged} />}
      {!rows.length ? (
        <Empty title="No bank lines matched yet">{d.booksOn ? 'Import or connect the bank statement in Books → Banking; receipts and payments for this project show up here.' : 'Switch on Books to match the bank statement.'}</Empty>
      ) : (
        <table className="data">
          <thead>
            <tr>
              <th>Bank line</th>
              <th>Matched to</th>
              <th className="num">Amount</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((b) => (
              <tr key={b.id}>
                <td>
                  {date(b.txn_date)} · {b.bank_account}
                  <div className="small muted">{[b.description, b.reference].filter(Boolean).join(' · ')}</div>
                </td>
                <td>
                  {b.title}
                  {b.reason && <div className="small muted">{b.reason}</div>}
                </td>
                <td className="num">{money2(Math.abs(Number(b.amount)))}</td>
                <td>
                  {b.status === 'applied' ? (
                    <span className="chip good">{b.applied_by === 'agent' ? 'applied by itself' : 'approved'}</span>
                  ) : (
                    <span className="chip warn">{Math.round(Number(b.confidence) * 100)}% sure</span>
                  )}
                </td>
                <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                  {b.status === 'pending' && d.canDecide && (
                    <>
                      <button className="btn sm primary" disabled={!!busy} onClick={() => decide(b.id, 'approve')}>
                        Approve
                      </button>{' '}
                      <button className="btn sm ghost" disabled={!!busy} onClick={() => decide(b.id, 'reject')}>
                        Not this
                      </button>
                    </>
                  )}
                  {b.status === 'pending' && !d.canDecide && <span className="small muted">waits for the accountant</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function NewBill({ projectId, onClose, onMade }: { projectId: string; onClose: () => void; onMade: (id: string) => void }) {
  const toast = useToast();
  const { data } = useQuery({ queryKey: ['records', 'vendor', 'all'], queryFn: () => get<{ items: Json[] }>('/api/v1/records/vendor?limit=200') });
  const [vendor, setVendor] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      title="New bill for this project"
      onClose={onClose}
      footer={
        <>
          <Link className="btn ghost" to="/o/vendor">
            Add a vendor
          </Link>
          <button
            className="btn primary"
            disabled={!vendor || busy}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await post<Json>(`/api/v1/projects/${projectId}/billing/new`, { kind: 'bill', vendorId: vendor });
                onMade(r.id);
              } catch (e) {
                toast((e as Error).message, true);
              } finally {
                setBusy(false);
              }
            }}
          >
            Create the bill
          </button>
        </>
      }
    >
      <div className="modal-body">
        <label className="field wide">
          Vendor
          <select value={vendor} onChange={(e) => setVendor(e.target.value)} autoFocus>
            <option value="">Choose…</option>
            {(data?.items ?? []).map((v) => (
              <option key={v.id} value={v.id}>
                {v.title ?? v.name}
              </option>
            ))}
          </select>
        </label>
        <p className="small muted wide" style={{ margin: 0 }}>
          The bill is booked to this project: enter its lines, GST and TDS on the next page. Its input GST counts here, and paying it (or the bank line that pays it) marks it paid.
        </p>
      </div>
    </Modal>
  );
}

const CADENCE: Record<string, string> = { weekly: 'every Friday', monthly: 'at each month-end', quarterly: 'each quarter-end' };

/** Automated billing: a recurring invoice from the project's time, or a flat recurring amount. */
function AutoBillPanel({ id }: { id: string }) {
  const qc = useQueryClient();
  const toast = useToast();
  const nav = useNavigate();
  const { data, refetch } = useQuery({ queryKey: ['project', id, 'autobill'], queryFn: () => get<Json>(`/api/v1/projects/${id}/auto-bill`) });
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const p = data?.profile as Json | null | undefined;
  const refresh = () => {
    refetch();
    qc.invalidateQueries({ queryKey: ['project', id] });
  };
  const billNow = async () => {
    if (!p) return;
    setBusy(true);
    try {
      const r = await post<{ id: string | null }>(`/api/v1/books/recurring/${p.id}/run`, {});
      if (r.id) nav(`/o/invoice/${r.id}`);
      else toast(p.mode === 'fixed' ? 'Could not create the invoice' : 'No unbilled billable time to invoice yet', true);
      refresh();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    if (!window.confirm('Turn off automated billing for this project? You can still invoice by hand.')) return;
    setBusy(true);
    try {
      await del(`/api/v1/projects/${id}/auto-bill`);
      refresh();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="panel">
      <div className="panel-head">
        <h2>Automated billing</h2>
        {p ? (
          <button className="btn sm ghost" onClick={() => setEdit(true)}>Edit</button>
        ) : (
          <button className="btn sm primary" onClick={() => setEdit(true)}>Set up</button>
        )}
      </div>
      {!p ? (
        <p className="small muted" style={{ padding: '0 12px 12px' }}>
          Off. Turn it on to raise an invoice automatically {CADENCE.monthly} — either swept from this project's unbilled billable time, or a flat recurring amount (a maintenance retainer). It lands as a draft unless you choose to finalize it automatically.
        </p>
      ) : (
        <div className="stack" style={{ padding: '0 12px 12px', gap: 6 }}>
          <div className="small">
            On — a {p.autoIssue ? 'finalized invoice' : 'draft invoice'} is created <b>{p.frequency === 'monthly' ? (p.billOn === 'month_start' ? 'on the 1st of each month' : 'at each month-end') : (CADENCE[p.frequency] ?? p.frequency)}</b>{' '}
            {p.mode === 'fixed'
              ? <>for <b>{money2(p.amount ?? 0)}</b>{p.taxInclusive ? ' (incl GST)' : p.taxRate ? ` + ${p.taxRate}% GST` : ''}{p.label ? ` — ${p.label}` : ''}</>
              : <>from all unbilled billable time{p.rate ? ` at ${p.rate}/hr` : ''}{p.forexPct ? ` + ${p.forexPct}% forex` : ''}</>}
            {(p.sendEmail || p.sendWhatsapp) && <>, auto-sent by {[p.sendEmail ? 'email' : null, p.sendWhatsapp ? 'WhatsApp' : null].filter(Boolean).join(' & ')}</>}
            . Next run <b>{date(p.nextDate)}</b>.
          </div>
          {p.lastRunAt && <div className="small muted">Last run {date(p.lastRunAt)}{p.runs ? ` · ${p.runs} invoice${p.runs === 1 ? '' : 's'} so far` : ''}{p.lastDocId ? <> · <Link to={`/o/invoice/${p.lastDocId}`}>view last</Link></> : null}</div>}
          {p.lastError && <div className="small bad">Last run note: {p.lastError}</div>}
          <div className="row" style={{ gap: 6 }}>
            <button className="btn sm" onClick={billNow} disabled={busy}>Create invoice now</button>
            <button className="btn sm ghost danger" onClick={turnOff} disabled={busy}>Turn off</button>
          </div>
        </div>
      )}
      {edit && <AutoBillModal id={id} profile={p ?? null} terms={(data?.paymentTerms as string) ?? ''} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); refresh(); }} />}
    </section>
  );
}

function AutoBillModal({ id, profile, terms, onClose, onSaved }: { id: string; profile: Json | null; terms?: string; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [mode, setMode] = useState<'time' | 'fixed'>((profile?.mode as 'time' | 'fixed') ?? 'time');
  const [frequency, setFrequency] = useState<string>(profile?.frequency ?? 'monthly');
  const [paymentTerms, setPaymentTerms] = useState<string>(terms ?? '');
  // time mode
  const [grouping, setGrouping] = useState<string>(profile?.grouping ?? 'task');
  const [rate, setRate] = useState<string>(profile?.rate != null ? String(profile.rate) : '40');
  const [currency, setCurrency] = useState<string>(profile?.currency ?? (profile?.mode === 'fixed' ? 'INR' : 'USD'));
  const [forexPct, setForexPct] = useState<string>(profile?.forexPct != null ? String(profile.forexPct) : '');
  // fixed mode
  const [amount, setAmount] = useState<string>(profile?.amount != null ? String(profile.amount) : '');
  const [label, setLabel] = useState<string>(profile?.label ?? 'Monthly maintenance');
  const [gst, setGst] = useState<string>(profile?.taxRate != null ? String(profile.taxRate) : '18');
  const [taxInclusive, setTaxInclusive] = useState<boolean>(profile?.taxInclusive ?? true);
  const [autoIssue, setAutoIssue] = useState<boolean>(profile ? !!profile.autoIssue : false);
  const [billOn, setBillOn] = useState<string>(profile?.billOn ?? 'month_end');
  const [sendEmail, setSendEmail] = useState<boolean>(!!profile?.sendEmail);
  const [sendWhatsapp, setSendWhatsapp] = useState<boolean>(!!profile?.sendWhatsapp);
  const [waTemplateId, setWaTemplateId] = useState<string>(profile?.waTemplateId ?? '');
  const waTpls = useQuery({ queryKey: ['books', 'wa-templates'], queryFn: () => get<{ account: boolean; templates: { id: string; name: string; header_type: string | null }[]; pending: { name: string; status: string; reason: string | null }[] }>('/api/v1/books/wa-templates'), enabled: sendWhatsapp });
  const [busy, setBusy] = useState(false);
  const pickMode = (m: 'time' | 'fixed') => {
    setMode(m);
    if (!profile) {
      // sensible fresh defaults: a flat retainer is usually issued automatically; currency follows the mode
      setAutoIssue(m === 'fixed');
      setCurrency(m === 'fixed' ? 'INR' : 'USD');
    }
  };
  const save = async () => {
    setBusy(true);
    try {
      await post(`/api/v1/projects/${id}/auto-bill`, {
        mode,
        frequency,
        autoIssue,
        billOn,
        sendEmail,
        sendWhatsapp,
        waTemplateId: sendWhatsapp ? (waTemplateId || null) : null,
        paymentTerms: paymentTerms || null,
        currency: currency.trim() ? currency.trim().toUpperCase() : null,
        ...(mode === 'time'
          ? { grouping, rate: rate === '' ? null : Number(rate), forexPct: forexPct === '' ? null : Number(forexPct) }
          : { amount: amount === '' ? null : Number(amount), label: label.trim() || null, taxRate: gst === '' ? null : Number(gst), taxInclusive }),
      });
      toast('Automated billing saved');
      onSaved();
    } catch (e) {
      toast((e as Error).message, true);
      setBusy(false);
    }
  };
  const isExport = currency.trim().toUpperCase() !== 'INR' && currency.trim() !== '';
  return (
    <Modal
      title="Automated billing"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn primary" onClick={save} disabled={busy}>Save</button>
        </>
      }
    >
      <div className="modal-body stack">
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button type="button" className={`chip-btn ${mode === 'time' ? 'on' : ''}`} onClick={() => pickMode('time')}>From logged time</button>
          <button type="button" className={`chip-btn ${mode === 'fixed' ? 'on' : ''}`} onClick={() => pickMode('fixed')}>Fixed amount (retainer / maintenance)</button>
        </div>
        <p className="muted small">
          {mode === 'time'
            ? "A recurring invoice is created from this project's unbilled billable time. It bills in the currency below — a non-INR currency is an export under LUT, so no GST. These settings also apply to invoices you raise by hand."
            : 'A flat recurring invoice for a fixed amount (e.g. a monthly maintenance retainer).'}
        </p>
        <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
          <label className="field">How often
            <select value={frequency} onChange={(e) => setFrequency(e.target.value)}>
              <option value="monthly">Monthly</option>
              <option value="weekly">Weekly (Fridays)</option>
              <option value="quarterly">Quarterly</option>
            </select>
          </label>
          {frequency === 'monthly' && (
            <label className="field">Raise on
              <select value={billOn} onChange={(e) => setBillOn(e.target.value)}>
                <option value="month_start">The 1st of the month</option>
                <option value="month_end">Month-end</option>
              </select>
            </label>
          )}
          <label className="field">Currency<input type="text" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} placeholder="INR" /><span className="muted small">non-INR = export, zero-rated under LUT</span></label>
          <label className="field">Payment due
            <select value={paymentTerms} onChange={(e) => setPaymentTerms(e.target.value)}>
              <option value="">Default</option>
              <option value="due_on_receipt">On receipt</option>
              <option value="net_7">Within 7 days</option>
              <option value="net_15">Within 15 days</option>
              <option value="net_30">Within 30 days</option>
              <option value="net_45">Within 45 days</option>
              <option value="net_60">Within 60 days</option>
              <option value="end_of_month">End of month</option>
              <option value="end_of_next_month">End of next month</option>
            </select>
          </label>
        </div>
        {mode === 'time' ? (
          <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
            <label className="field">Group lines by
              <select value={grouping} onChange={(e) => setGrouping(e.target.value)}>
                <option value="task">Task</option>
                <option value="person">Person</option>
                <option value="detailed">One line per entry</option>
              </select>
            </label>
            <label className="field">Rate /hr<input type="number" min={0} value={rate} onChange={(e) => setRate(e.target.value)} /><span className="muted small">applied to all billable time</span></label>
            <label className="field">Forex charge %<input type="number" min={0} max={100} value={forexPct} onChange={(e) => setForexPct(e.target.value)} placeholder="0" /></label>
          </div>
        ) : (
          <>
            <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
              <label className="field">Amount<input type="number" min={0} value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="1200" autoFocus /></label>
              <label className="field">Description<input type="text" maxLength={200} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Monthly maintenance" /></label>
              <label className="field">GST %<input type="number" min={0} max={100} value={gst} onChange={(e) => setGst(e.target.value)} disabled={isExport} /><span className="muted small">{isExport ? 'export — no GST' : ''}</span></label>
            </div>
            {!isExport && (
              <label className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input type="checkbox" checked={taxInclusive} onChange={(e) => setTaxInclusive(e.target.checked)} />
                <span>The amount already includes GST (e.g. ₹1,200 incl GST).</span>
              </label>
            )}
          </>
        )}
        <label className="row" style={{ gap: 8, alignItems: 'center' }}>
          <input type="checkbox" checked={autoIssue} onChange={(e) => setAutoIssue(e.target.checked)} />
          <span>Finalize each invoice automatically (assign GST number &amp; post, and apply your saved signature). Leave off to get a draft to review first.</span>
        </label>
        {autoIssue && (
          <div className="panel stack" style={{ padding: '8px 12px', gap: 6 }}>
            <b className="small">Auto-send once issued</b>
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={sendEmail} onChange={(e) => setSendEmail(e.target.checked)} />
              <span>Email the invoice (PDF attached) to the customer's contacts</span>
            </label>
            <label className="row" style={{ gap: 8, alignItems: 'center' }}>
              <input type="checkbox" checked={sendWhatsapp} onChange={(e) => setSendWhatsapp(e.target.checked)} />
              <span>WhatsApp the invoice to the customer's number</span>
            </label>
            {sendWhatsapp && (
              !waTpls.data ? <span className="muted small">Loading templates…</span> : !waTpls.data.account ? (
                <span className="small bad">No WhatsApp Business account connected — connect one in Settings.</span>
              ) : (
                <div className="stack" style={{ gap: 4 }}>
                  {waTpls.data.templates.length > 0 && (
                    <label className="field">WhatsApp template
                      <select value={waTemplateId} onChange={(e) => setWaTemplateId(e.target.value)}>
                        <option value="">Choose a template…</option>
                        {waTpls.data.templates.map((t) => <option key={t.id} value={t.id}>{t.name}{t.header_type === 'document' ? ' (with PDF)' : ''}</option>)}
                      </select>
                    </label>
                  )}
                  {waTpls.data.pending.map((p) => (
                    <span key={p.name} className="small muted">Template <b>{p.name}</b> is {p.status.toLowerCase() === 'rejected' ? `rejected by Meta${p.reason ? `: ${p.reason}` : ''}` : `${p.status.toLowerCase()} with Meta — selectable once approved`}.</span>
                  ))}
                  {!waTpls.data.templates.some((t) => t.name === 'invoice_ready') && !waTpls.data.pending.some((p) => p.name === 'invoice_ready') && (
                    <button type="button" className="btn sm" disabled={busy} onClick={async () => { setBusy(true); try { const r = await post<{ status: string }>('/api/v1/books/wa-templates/create-invoice', {}); toast(`Template submitted to WhatsApp (${r.status.toLowerCase()}). It appears here once approved.`); waTpls.refetch(); } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); } }}>Create an invoice template for approval</button>
                  )}
                  {waTpls.data.templates.length === 0 && <span className="small muted">No approved template yet — submit one and wait for Meta's approval.</span>}
                </div>
              )
            )}
            <span className="muted small">Business-initiated WhatsApp needs an approved template (Meta rule); email just needs your mail key configured.</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
