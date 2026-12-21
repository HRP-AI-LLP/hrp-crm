/** "Send invoice" on an issued invoice: email (edit recipients/subject/body, preview, attach a mail
 *  thread, map recipients to contacts) or WhatsApp (approved template). */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { get, post } from '../../lib/api';
import { documentPdf } from '../../lib/dsc';
import { bytesToB64 } from '../../lib/doc-pdf';
import { useAuth } from '../../lib/auth';
import { Modal, Spinner, useToast } from '../ui';

type Recipients = { invoiceNumber: string | null; buyerName: string | null; buyerEmail: string | null; buyerPhone: string | null; contacts: { id: string; name: string; email: string | null; phone: string | null }[] };
type Templates = { account: boolean; templates: { id: string; name: string; category: string; header_type: string | null; body_text: string | null }[]; pending: { name: string; status: string; reason: string | null }[] };
type Draft = { subject: string; body: string; to: string[]; pdfName: string };
type ThreadHit = { source: string; sourceLabel: string; key: string; subject: string; from: string | null; last: string | null; count: number };
type SearchResult = { threads: ThreadHit[]; sources: { id: string; label: string; kind: string }[]; errors: string[] };

const isEmail = (v: string) => /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(v);
// split a pasted string into clean candidate addresses (handles commas, semicolons, spaces, <>)
const splitEmails = (raw: string) => raw.split(/[,;\s]+/).map((e) => e.trim().replace(/^[<]+|[>]+$/g, '').toLowerCase()).filter(Boolean);

export function SendInvoiceButton({ invoiceId }: { invoiceId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn sm" onClick={() => setOpen(true)}>Send invoice</button>
      {open && <SendModal invoiceId={invoiceId} onClose={() => setOpen(false)} />}
    </>
  );
}

function SendModal({ invoiceId, onClose }: { invoiceId: string; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const { me } = useAuth();
  const [tab, setTab] = useState<'email' | 'whatsapp'>('email');
  const [busy, setBusy] = useState(false);
  const rec = useQuery({ queryKey: ['invoice', invoiceId, 'recipients'], queryFn: () => get<Recipients>(`/api/v1/books/invoices/${invoiceId}/send-recipients`) });
  const draft = useQuery({ queryKey: ['invoice', invoiceId, 'email-draft'], queryFn: () => get<Draft>(`/api/v1/books/invoices/${invoiceId}/email-draft`), enabled: tab === 'email' });
  const tpl = useQuery({ queryKey: ['invoice', invoiceId, 'wa-templates'], queryFn: () => get<Templates>(`/api/v1/books/invoices/${invoiceId}/wa-templates`), enabled: tab === 'whatsapp' });

  // email recipients
  const emailOptions = useMemo(() => {
    const s = new Set<string>();
    const out: string[] = [];
    for (const e of [rec.data?.buyerEmail, ...(rec.data?.contacts ?? []).map((c) => c.email)]) if (e && !s.has(e.toLowerCase())) { s.add(e.toLowerCase()); out.push(e); }
    return out;
  }, [rec.data]);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [newEmail, setNewEmail] = useState('');
  const [extra, setExtra] = useState<string[]>([]);
  const [ccList, setCcList] = useState<string[]>([]);
  const [newCc, setNewCc] = useState('');
  const chosenEmails = [...new Set([...emailOptions.filter((e) => picked[e] ?? true), ...extra].map((e) => e.toLowerCase()))];

  // subject / body (prefilled from the draft)
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (draft.data && !touched) { setSubject(draft.data.subject); setBody(draft.data.body); }
  }, [draft.data, touched]);
  const [showPreview, setShowPreview] = useState(false);

  // map recipients to contacts
  const [mapContacts, setMapContacts] = useState(true);

  // attach a mail thread
  const [q, setQ] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResult | null>(null);
  const [thread, setThread] = useState<ThreadHit | null>(null);
  const [fmt, setFmt] = useState({ pdf: true, files: true, eml: true });
  const searchMail = async () => {
    if (q.trim().length < 3) return toast('Type at least 3 characters to search your mailbox', true);
    setSearching(true);
    try { setResults(await get<SearchResult>(`/api/v1/books/invoices/${invoiceId}/mail-search?q=${encodeURIComponent(q.trim())}`)); }
    catch (e) { toast((e as Error).message, true); }
    finally { setSearching(false); }
  };

  // whatsapp
  const phoneOptions = useMemo(() => {
    const s = new Set<string>();
    const out: { label: string; value: string }[] = [];
    for (const c of rec.data?.contacts ?? []) if (c.phone && !s.has(c.phone)) { s.add(c.phone); out.push({ label: `${c.name} · ${c.phone}`, value: c.phone }); }
    if (rec.data?.buyerPhone && !s.has(rec.data.buyerPhone)) out.unshift({ label: rec.data.buyerPhone, value: rec.data.buyerPhone });
    return out;
  }, [rec.data]);
  const [waNumber, setWaNumber] = useState('');
  const [templateId, setTemplateId] = useState('');
  const effectiveNumber = waNumber || rec.data?.buyerPhone || phoneOptions[0]?.value || '';

  const sendEmail = async () => {
    const clean = (arr: string[]) => [...new Set(arr.map((e) => e.trim().replace(/^[<,;\s]+|[>,;\s]+$/g, '').toLowerCase()).filter(Boolean))];
    const toClean = clean(chosenEmails);
    const ccClean = clean(ccList).filter((e) => !toClean.includes(e));
    if (!toClean.length) return toast('Pick at least one recipient', true);
    const bad = [...toClean, ...ccClean].filter((e) => !isEmail(e));
    if (bad.length) return toast(`Fix these addresses (remove and re-add): ${bad.join(', ')}`, true);
    if (!subject.trim()) return toast('Add a subject', true);
    setBusy(true);
    try {
      // render the invoice PDF exactly as the preview does (same template), so the sent PDF matches it
      let invoicePdf: string | undefined;
      try { invoicePdf = bytesToB64(await documentPdf('invoice', invoiceId, me)); }
      catch (e) { toast(`Could not build the invoice PDF: ${(e as Error).message}`, true); setBusy(false); return; }
      const r = await post<{ sent: string[]; cc: string[]; mapped: { created: number; linked: number } }>(`/api/v1/books/invoices/${invoiceId}/send-email`, {
        to: toClean,
        cc: ccClean.length ? ccClean : undefined,
        subject: subject.trim(),
        body: body.trim() || undefined,
        mapContacts,
        invoicePdf,
        pdfName: draft.data?.pdfName,
        thread: thread ? { source: thread.source, key: thread.key, formats: fmt } : undefined,
      });
      const mapNote = mapContacts && (r.mapped.created || r.mapped.linked) ? ` · ${r.mapped.created} contact(s) added, ${r.mapped.linked} link(s)` : '';
      toast(`Invoice emailed to ${r.sent.join(', ')}${mapNote}`);
      qc.invalidateQueries({ queryKey: ['timeline', 'invoice', invoiceId] });
      qc.invalidateQueries({ queryKey: ['invoice', invoiceId] });
      onClose();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const createTpl = async () => {
    setBusy(true);
    try {
      const r = await post<{ status: string }>(`/api/v1/books/wa-templates/create-invoice`, {});
      toast(r.status === 'APPROVED' ? 'Template approved — you can send now' : `Template submitted to WhatsApp (${r.status.toLowerCase()}). It appears here once Meta approves it.`);
      tpl.refetch();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };
  const sendWa = async () => {
    if (!effectiveNumber) return toast('Choose or enter a number', true);
    setBusy(true);
    try {
      const r = await post<{ sent: string[] }>(`/api/v1/books/invoices/${invoiceId}/send-whatsapp`, { to: effectiveNumber, templateId: templateId || null });
      toast(`Invoice sent on WhatsApp to ${r.sent.join(', ')}`);
      qc.invalidateQueries({ queryKey: ['timeline', 'invoice', invoiceId] });
      onClose();
    } catch (e) { toast((e as Error).message, true); } finally { setBusy(false); }
  };

  const addExtra = () => {
    const cands = splitEmails(newEmail);
    const known = new Set([...extra, ...emailOptions.map((x) => x.toLowerCase())]);
    const ok = cands.filter((v) => isEmail(v) && !known.has(v));
    const bad = cands.filter((v) => !isEmail(v));
    if (ok.length) { setExtra([...extra, ...ok]); setNewEmail(''); }
    if (bad.length) toast(`Not a valid email: ${bad.join(', ')}`, true);
    else if (!ok.length) toast('Enter a new valid email', true);
  };
  const addCc = () => {
    const cands = splitEmails(newCc);
    const ok = cands.filter((v) => isEmail(v) && !ccList.includes(v));
    const bad = cands.filter((v) => !isEmail(v));
    if (ok.length) { setCcList([...ccList, ...ok]); setNewCc(''); }
    if (bad.length) toast(`Not a valid email: ${bad.join(', ')}`, true);
    else if (!ok.length) toast('Enter a valid email', true);
  };

  return (
    <Modal
      title={`Send invoice ${rec.data?.invoiceNumber ?? ''}`.trim()}
      onClose={onClose}
      footer={
        tab === 'email'
          ? <button className="btn primary" onClick={sendEmail} disabled={busy}>{busy ? 'Sending…' : `Send email${thread ? ' + thread' : ''} (PDF attached)`}</button>
          : <button className="btn primary" onClick={sendWa} disabled={busy}>Send on WhatsApp</button>
      }
    >
      <div className="modal-body stack">
        <div className="row" style={{ gap: 6 }}>
          <button type="button" className={`chip-btn ${tab === 'email' ? 'on' : ''}`} onClick={() => setTab('email')}>Email</button>
          <button type="button" className={`chip-btn ${tab === 'whatsapp' ? 'on' : ''}`} onClick={() => setTab('whatsapp')}>WhatsApp</button>
        </div>
        {!rec.data ? <Spinner /> : tab === 'email' ? (
          <>
            <div className="stack" style={{ gap: 4 }}>
              <span className="small muted">To</span>
              {emailOptions.length === 0 && extra.length === 0 && <span className="small bad">No email on file for this customer — add one below.</span>}
              {emailOptions.map((e) => (
                <label key={e} className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked={picked[e] ?? true} onChange={(ev) => setPicked({ ...picked, [e]: ev.target.checked })} />
                  <span>{e}</span>
                </label>
              ))}
              {extra.map((e) => (
                <label key={e} className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <input type="checkbox" checked readOnly />
                  <span>{e}</span>
                  <button className="btn sm ghost" onClick={() => setExtra(extra.filter((x) => x !== e))}>Remove</button>
                </label>
              ))}
              <div className="row" style={{ gap: 6 }}>
                <input type="email" placeholder="Add another recipient" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addExtra(); } }} style={{ flex: 1 }} />
                <button className="btn sm" onClick={addExtra}>Add</button>
              </div>
            </div>
            <div className="stack" style={{ gap: 4 }}>
              <span className="small muted">Cc</span>
              {ccList.map((e) => (
                <label key={e} className="row" style={{ gap: 8, alignItems: 'center' }}><span>{e}</span><button className="btn sm ghost" onClick={() => setCcList(ccList.filter((x) => x !== e))}>Remove</button></label>
              ))}
              <div className="row" style={{ gap: 6 }}>
                <input type="email" placeholder="Add a Cc (optional)" value={newCc} onChange={(e) => setNewCc(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCc(); } }} style={{ flex: 1 }} />
                <button className="btn sm" onClick={addCc}>Add</button>
              </div>
            </div>
            <label className="field">Subject<input value={subject} onChange={(e) => { setSubject(e.target.value); setTouched(true); }} placeholder="Email subject" /></label>
            <label className="field">Body<textarea rows={6} value={body} onChange={(e) => { setBody(e.target.value); setTouched(true); }} placeholder="Email body" /></label>
            <div className="row small muted" style={{ gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
              <span>📎 {draft.data?.pdfName ?? 'invoice.pdf'}</span>
              <a href={`/print/invoice/${invoiceId}`} target="_blank" rel="noreferrer">View PDF</a>
              <button type="button" className="btn sm ghost" onClick={() => setShowPreview((v) => !v)}>{showPreview ? 'Hide preview' : 'Preview email'}</button>
            </div>
            {showPreview && (
              <div style={{ border: '1px solid var(--line)', borderRadius: 8, padding: 12 }}>
                <div className="small muted">Subject</div>
                <div style={{ fontWeight: 600, marginBottom: 8 }}>{subject || '—'}</div>
                <div className="small muted">Body</div>
                <div style={{ whiteSpace: 'pre-wrap' }}>{body || '—'}</div>
                <div className="small muted" style={{ marginTop: 8 }}>Attachments: {draft.data?.pdfName ?? 'invoice.pdf'}{thread ? `, email thread (${[fmt.pdf && 'PDF', fmt.files && 'files', fmt.eml && '.eml'].filter(Boolean).join(' + ')})` : ''}</div>
              </div>
            )}
            <details className="stack" style={{ gap: 6, border: '1px solid var(--line)', borderRadius: 8, padding: '8px 12px' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>Attach an email thread from your mailbox {thread ? '✓' : ''}</summary>
              <div className="stack" style={{ gap: 8, marginTop: 8 }}>
                <div className="row" style={{ gap: 6 }}>
                  <input placeholder="Search your mail (e.g. work completion, acknowledgment)" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); searchMail(); } }} style={{ flex: 1 }} />
                  <button className="btn sm" onClick={searchMail} disabled={searching}>{searching ? 'Searching…' : 'Search'}</button>
                </div>
                {results && results.sources.length === 0 && <span className="small bad">No mailbox connected. Connect your Gmail/Outlook in Settings → Integrations.</span>}
                {results?.errors?.map((er, i) => <span key={i} className="small bad">{er}</span>)}
                {results && results.threads.length === 0 && results.sources.length > 0 && <span className="small muted">No matching threads.</span>}
                {results?.threads.map((t) => (
                  <label key={`${t.source}:${t.key}`} className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
                    <input type="radio" name="thread" checked={thread?.source === t.source && thread?.key === t.key} onChange={() => setThread(t)} />
                    <span className="small">
                      <b>{t.subject || '(no subject)'}</b><br />
                      <span className="muted">{t.from ?? ''}{t.from ? ' · ' : ''}{t.count} message(s) · {t.sourceLabel}{t.last ? ` · ${new Date(t.last).toLocaleDateString()}` : ''}</span>
                    </span>
                  </label>
                ))}
                {thread && (
                  <div className="stack" style={{ gap: 4 }}>
                    <span className="small muted">Attach this thread as:</span>
                    <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={fmt.pdf} onChange={(e) => setFmt({ ...fmt, pdf: e.target.checked })} /> PDF of the conversation</label>
                    <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={fmt.files} onChange={(e) => setFmt({ ...fmt, files: e.target.checked })} /> Files inside the thread</label>
                    <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={fmt.eml} onChange={(e) => setFmt({ ...fmt, eml: e.target.checked })} /> Original .eml messages</label>
                    <button className="btn sm ghost" onClick={() => setThread(null)}>Clear selected thread</button>
                  </div>
                )}
              </div>
            </details>
            <label className="row" style={{ gap: 8, alignItems: 'flex-start' }}>
              <input type="checkbox" checked={mapContacts} onChange={(e) => setMapContacts(e.target.checked)} />
              <span className="small">After sending, save recipients as contacts on this account and link them to the invoice, deal/order and project.</span>
            </label>
          </>
        ) : (
          <>
            <p className="muted small">WhatsApp carries the same view-&-pay link and the invoice PDF. Meta requires an approved template unless the customer messaged you in the last 24 hours.</p>
            <label className="field">To (mobile with country code)
              {phoneOptions.length > 0 && (
                <select value={waNumber} onChange={(e) => setWaNumber(e.target.value)}>
                  {phoneOptions.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
                  <option value="">Type a new number…</option>
                </select>
              )}
              {(waNumber === '' || phoneOptions.length === 0) && <input type="tel" placeholder="+1 555 123 4567" value={waNumber} onChange={(e) => setWaNumber(e.target.value)} />}
            </label>
            {!tpl.data ? <Spinner /> : !tpl.data.account ? (
              <p className="small bad">No WhatsApp Business account is connected. Connect one in Settings to send on WhatsApp.</p>
            ) : (
              <div className="stack" style={{ gap: 6 }}>
                {tpl.data.templates.length > 0 && (
                  <label className="field">Template
                    <select value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                      <option value="">Free text (24h window only)</option>
                      {tpl.data.templates.map((t) => <option key={t.id} value={t.id}>{t.name}{t.header_type === 'document' ? ' (with PDF)' : ''}</option>)}
                    </select>
                  </label>
                )}
                {tpl.data.pending.map((p) => (
                  <div key={p.name} className="small muted">
                    Template <b>{p.name}</b> is {p.status.toLowerCase() === 'rejected' ? `rejected by Meta${p.reason ? `: ${p.reason}` : ''}` : `${p.status.toLowerCase()} with Meta — it becomes selectable here once approved`}.
                  </div>
                ))}
                {!tpl.data.templates.some((t) => t.name === 'invoice_ready') && !tpl.data.pending.some((p) => p.name === 'invoice_ready') && (
                  <button className="btn sm" disabled={busy} onClick={createTpl}>Create an invoice template for approval</button>
                )}
                {tpl.data.templates.length === 0 && <span className="small muted">No approved invoice template yet — submit one above and wait for Meta, or send free text if the customer messaged you in the last 24 hours.</span>}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
