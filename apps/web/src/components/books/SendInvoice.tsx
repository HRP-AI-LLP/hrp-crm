/** "Send invoice" on an issued invoice: email (pick addresses, attach PDF) or WhatsApp (approved template). */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { get, post } from '../../lib/api';
import { Modal, Spinner, useToast } from '../ui';

type Json = Record<string, any>;
type Recipients = { invoiceNumber: string | null; buyerName: string | null; buyerEmail: string | null; buyerPhone: string | null; contacts: { id: string; name: string; email: string | null; phone: string | null }[] };
type Templates = { account: boolean; templates: { id: string; name: string; category: string; header_type: string | null; body_text: string | null }[]; pending: { name: string; status: string; reason: string | null }[] };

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
  const [tab, setTab] = useState<'email' | 'whatsapp'>('email');
  const [busy, setBusy] = useState(false);
  const rec = useQuery({ queryKey: ['invoice', invoiceId, 'recipients'], queryFn: () => get<Recipients>(`/api/v1/books/invoices/${invoiceId}/send-recipients`) });
  const tpl = useQuery({ queryKey: ['invoice', invoiceId, 'wa-templates'], queryFn: () => get<Templates>(`/api/v1/books/invoices/${invoiceId}/wa-templates`), enabled: tab === 'whatsapp' });

  // email state
  const emailOptions = useMemo(() => {
    const s = new Set<string>();
    const out: string[] = [];
    for (const e of [rec.data?.buyerEmail, ...(rec.data?.contacts ?? []).map((c) => c.email)]) if (e && !s.has(e.toLowerCase())) { s.add(e.toLowerCase()); out.push(e); }
    return out;
  }, [rec.data]);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const [newEmail, setNewEmail] = useState('');
  const [extra, setExtra] = useState<string[]>([]);
  const [message, setMessage] = useState('');
  const chosenEmails = [...emailOptions.filter((e) => picked[e] ?? true), ...extra];

  // whatsapp state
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
    if (!chosenEmails.length) return toast('Pick at least one email address', true);
    setBusy(true);
    try {
      const r = await post<{ sent: string[] }>(`/api/v1/books/invoices/${invoiceId}/send-email`, { to: chosenEmails, message: message || null });
      toast(`Invoice emailed to ${r.sent.join(', ')}`);
      qc.invalidateQueries({ queryKey: ['timeline', 'invoice', invoiceId] });
      onClose();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const createTpl = async () => {
    setBusy(true);
    try {
      const r = await post<{ status: string }>(`/api/v1/books/wa-templates/create-invoice`, {});
      toast(r.status === 'APPROVED' ? 'Template approved — you can send now' : `Template submitted to WhatsApp (${r.status.toLowerCase()}). It appears here once Meta approves it.`);
      tpl.refetch();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };
  const sendWa = async () => {
    if (!effectiveNumber) return toast('Choose or enter a number', true);
    setBusy(true);
    try {
      const r = await post<{ sent: string[] }>(`/api/v1/books/invoices/${invoiceId}/send-whatsapp`, { to: effectiveNumber, templateId: templateId || null });
      toast(`Invoice sent on WhatsApp to ${r.sent.join(', ')}`);
      qc.invalidateQueries({ queryKey: ['timeline', 'invoice', invoiceId] });
      onClose();
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Send invoice ${rec.data?.invoiceNumber ?? ''}`.trim()}
      onClose={onClose}
      footer={
        tab === 'email'
          ? <button className="btn primary" onClick={sendEmail} disabled={busy}>Email invoice (PDF attached)</button>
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
            <p className="muted small">A professional email with the invoice summary, a view-&-pay link, and the invoice PDF attached.</p>
            {emailOptions.length === 0 && extra.length === 0 && <p className="small bad">No email on file for this customer — add one below.</p>}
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
              <input type="email" placeholder="Add another email" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} style={{ flex: 1 }} />
              <button className="btn sm" onClick={() => { const v = newEmail.trim().toLowerCase(); if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v) && !extra.includes(v)) { setExtra([...extra, v]); setNewEmail(''); } else toast('Enter a valid email', true); }}>Add</button>
            </div>
            <label className="field">Message (optional)<textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="A short note to the customer (optional)" /></label>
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
