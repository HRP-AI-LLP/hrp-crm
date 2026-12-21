/**
 * Sending an issued invoice to the customer over email (a professional HTML mail with the invoice
 * summary, a view-&-pay link and the PDF attached) and over WhatsApp (an approved utility template,
 * or free text within the 24-hour window, carrying the same link). The recipient list is drawn from
 * the customer's contacts; the sender can also type a fresh address or number.
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { badRequest, notFound } from '../lib/errors';
import type { Db } from '../lib/db';
import { parseMail, type ParsedMail } from '../lib/mime';
import { sendPlatformMail } from './mailer';
import { invoicePdfBase64 } from './invoice-pdf';
import { fetchThread, searchThreads, mailSources } from './mail-threads';
import { createRecord } from './records';
import { canContact } from './privacy';
import { letterhead } from './quotes';
import type { RecordCtx } from './records';
import { createTemplate, docToken, sendWa, templatePayload, upsertConversation, waNumber, whatsappAccount, windowOpen, type TemplateRow } from './whatsapp';
import type { Env } from '../env';

interface Sendable {
  id: string;
  invoice_number: string | null;
  status: string;
  doc_type: string;
  currency: string;
  grand_total: number;
  balance_due: number;
  buyer_name: string | null;
  account_id: string | null;
  account_name: string | null;
  account_phone: string | null;
  project_id: string | null;
  deal_id: string | null;
  sales_order_id: string | null;
  contact_id: string | null;
}

async function loadSendable(ctx: RecordCtx, id: string): Promise<Sendable> {
  const row = await ctx.tx.one<Sendable>(
    `select i.id, i.invoice_number, i.status, i.doc_type, i.currency, i.grand_total::float8 as grand_total,
            i.balance_due::float8 as balance_due, i.buyer_name, i.account_id, i.project_id, i.deal_id, i.sales_order_id, i.contact_id,
            a.name as account_name, a.phone as account_phone
       from invoices i left join accounts a on a.tenant_id = i.tenant_id and a.id = i.account_id
      where i.tenant_id = $1 and i.id = $2 and i.deleted_at is null`,
    [ctx.tenantId, id],
  );
  if (!row) throw notFound('Invoice not found');
  if (row.doc_type !== 'tax_invoice') throw badRequest('Only tax invoices can be sent');
  if (!['issued', 'partially_paid'].includes(row.status)) throw badRequest('Issue the invoice before sending it');
  return row;
}

const money = (n: number, c: string) => `${c === 'INR' ? '₹' : c === 'USD' ? '$' : `${c} `}${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Contacts (and the invoice's own buyer details) that can receive the invoice. */
export async function invoiceRecipients(ctx: RecordCtx, id: string) {
  const inv = await loadSendable(ctx, id);
  const contacts = inv.account_id
    ? await ctx.tx.query<{ id: string; name: string; email: string | null; phone: string | null }>(
        `select id, full_name as name, email, phone from contacts where tenant_id = $1 and account_id = $2 and deleted_at is null and (email is not null or phone is not null) order by full_name`,
        [ctx.tenantId, inv.account_id],
      )
    : [];
  return {
    invoiceNumber: inv.invoice_number,
    buyerName: inv.buyer_name ?? inv.account_name,
    buyerEmail: contacts.find((c) => c.email)?.email ?? null,
    buyerPhone: inv.account_phone ?? contacts.find((c) => c.phone)?.phone ?? null,
    contacts,
  };
}

type MailAttachment = { filename: string; content: string };

/** base64 of raw bytes (Resend attachment content). */
function b64(u: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(bin);
}

const money2 = money; // alias for clarity below

/** The invoice email subject + body text. `body` (plain text, newlines kept) overrides the default paragraph. */
function renderInvoiceEmail(inv: Sendable, company: { name: string; email?: string | null; phone?: string | null }, viewUrl: string, body: string) {
  const brand = '#0b6b85';
  const amount = inv.balance_due > 0 ? inv.balance_due : inv.grand_total;
  const num = inv.invoice_number ?? 'Invoice';
  const subject = `Invoice ${num} from ${company.name} — ${money2(amount, inv.currency)}`;
  const bodyHtml = esc(body).replace(/\n/g, '<br>');
  const html = `<!doctype html><html><body style="margin:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2230">
  <div style="max-width:600px;margin:0 auto;padding:24px">
    <div style="background:#fff;border:1px solid #e3e8ee;border-radius:10px;overflow:hidden">
      <div style="background:${brand};color:#fff;padding:18px 24px"><div style="font-size:18px;font-weight:bold">${esc(company.name)}</div><div style="font-size:12px;opacity:.85">Tax Invoice ${esc(num)}</div></div>
      <div style="padding:24px">
        <p style="margin:0 0 16px;line-height:1.5">${bodyHtml}</p>
        <table style="width:100%;border-collapse:collapse;margin:8px 0 18px;font-size:14px">
          <tr><td style="padding:6px 0;color:#5a6472">Invoice</td><td style="padding:6px 0;text-align:right;font-weight:bold">${esc(num)}</td></tr>
          <tr><td style="padding:6px 0;color:#5a6472">Amount ${inv.balance_due > 0 && inv.balance_due !== inv.grand_total ? 'due' : 'payable'}</td><td style="padding:6px 0;text-align:right;font-weight:bold">${money2(amount, inv.currency)}</td></tr>
        </table>
        <a href="${viewUrl}" style="display:inline-block;background:${brand};color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:bold">View &amp; pay invoice</a>
        <p style="margin:18px 0 0;font-size:12px;color:#8a929e">The invoice PDF is attached. If the button doesn't work, open: <a href="${viewUrl}" style="color:${brand}">${esc(viewUrl)}</a></p>
      </div>
      <div style="border-top:1px solid #eef1f5;padding:14px 24px;font-size:12px;color:#8a929e">${esc(company.name)}${company.email ? ` · ${esc(company.email)}` : ''}${company.phone ? ` · ${esc(company.phone)}` : ''}</div>
    </div>
  </div></body></html>`;
  const text = `${body}\n\nView & pay: ${viewUrl}\n\n${company.name}`;
  return { subject, html, text };
}

/** The default editable draft (subject + plain-text body + current recipients) for the compose screen. */
export async function invoiceEmailDraft(ctx: RecordCtx, env: Env, origin: string, id: string) {
  const inv = await loadSendable(ctx, id);
  const company = await letterhead(ctx);
  const amount = inv.balance_due > 0 ? inv.balance_due : inv.grand_total;
  const num = inv.invoice_number ?? 'Invoice';
  const greeting = inv.buyer_name ? `Dear ${inv.buyer_name},` : 'Hello,';
  const body = `${greeting}\n\nPlease find attached invoice ${num} for ${money2(amount, inv.currency)}. We appreciate your business and look forward to your payment by the due date.`;
  const rec = await invoiceRecipients(ctx, id);
  const def = renderInvoiceEmail(inv, company, `${origin}/doc/preview`, body);
  return {
    subject: def.subject,
    body,
    to: rec.contacts.filter((c) => c.email).map((c) => c.email as string),
    contacts: rec.contacts,
    pdfName: `${String(num).replace(/[\/]/g, '-')}.pdf`,
  };
}

/** Mailboxes this person may read (their Gmail/Outlook + intake). Compute in a read tx, then search/fetch outside it. */
export async function invoiceMailSources(ctx: RecordCtx) {
  return mailSources(ctx);
}

/** Search the given mailboxes for threads matching words. Runs OUTSIDE any db transaction. */
export async function searchInvoiceMail(env: Env, db: Db, tenantId: string, sources: Awaited<ReturnType<typeof mailSources>>, q: string) {
  return searchThreads(env, db, tenantId, sources, q);
}

const safeName = (s: string) => (s || 'file').replace(/[^A-Za-z0-9 ._-]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 80) || 'file';

/** Build the chosen attachments for a picked mail thread: a conversation PDF, the files inside it, and/or the raw .eml of each message. Runs OUTSIDE any db transaction. */
export async function threadAttachments(
  env: Env,
  db: Db,
  tenantId: string,
  sources: Awaited<ReturnType<typeof mailSources>>,
  source: string,
  key: string,
  formats: { pdf?: boolean; files?: boolean; eml?: boolean },
): Promise<{ attachments: MailAttachment[]; summary: { messages: number; files: number; subject: string } }> {
  const raws = await fetchThread(env, db, tenantId, sources, source, key);
  if (!raws.length) throw badRequest('No messages were found in that email thread');
  const msgs = raws.map((r) => parseMail(r));
  const used = new Set<string>();
  const uniq = (n: string) => {
    let name = safeName(n);
    if (!used.has(name)) { used.add(name); return name; }
    const dot = name.lastIndexOf('.');
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    let i = 2;
    while (used.has(`${base} (${i})${ext}`)) i++;
    const out = `${base} (${i})${ext}`;
    used.add(out);
    return out;
  };
  const attachments: MailAttachment[] = [];
  let totalBytes = 0;
  const cap = 18 * 1024 * 1024; // keep well under the provider's ~40MB limit alongside the invoice PDF
  const push = (filename: string, bytes: Uint8Array) => {
    if (totalBytes + bytes.length > cap) return false;
    totalBytes += bytes.length;
    attachments.push({ filename: uniq(filename), content: b64(bytes) });
    return true;
  };
  let fileCount = 0;
  if (formats.pdf) {
    const pdf = await threadPdf(msgs);
    push('Email thread.pdf', pdf);
  }
  if (formats.files) {
    for (const m of msgs) for (const a of m.attachments) {
      if (a.inline) continue;
      if (push(a.filename || 'attachment', a.bytes)) fileCount++;
    }
  }
  if (formats.eml) {
    msgs.forEach((m, i) => push(`${safeName(m.subject || 'email')}.eml`, raws[i]!));
  }
  return { attachments, summary: { messages: msgs.length, files: fileCount, subject: msgs[0]?.subject ?? '' } };
}

/** Turn an email HTML part into text with real paragraph breaks. */
function htmlToText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|table)>/gi, '\n')
    .replace(/<br\s*\/?>(?!$)/gi, '\n')
    .replace(/<\/(td|th)>/gi, '  ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&rsquo;|&apos;/gi, "'").replace(/&ldquo;|&rdquo;/gi, '"').replace(/&mdash;/gi, '-').replace(/&[a-z]+;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Trim the quoted reply history so each message shows mainly its own content. */
function stripQuoted(t: string): string {
  const markers = [
    /\n-{2,}\s*Original Message\s*-{2,}/i,
    /\nOn .{0,160}?wrote:/i,
    /\n_{5,}/,
    /\nFrom: .{1,200}\n(Sent|To|Date): /i,
    /\n>{1,} ?/,
  ];
  let cut = t.length;
  for (const re of markers) { const m = t.match(re); if (m && m.index != null && m.index < cut) cut = m.index; }
  const head = t.slice(0, cut).trim();
  // if trimming leaves almost nothing, the message probably IS the quoted body — keep it whole
  return head.length >= 40 ? head : t.trim();
}

/** The readable body of one message: prefer the HTML part (keeps paragraphs), else the plain text. */
function messageBody(m: ParsedMail): string {
  const raw = m.html ? htmlToText(m.html) : (m.text || '');
  return stripQuoted(raw).slice(0, 20000) || '(no text content)';
}

/** A simple, readable PDF of an email conversation (text only), oldest first. */
async function threadPdf(msgs: ParsedMail[]): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 595, H = 842, M = 48, size = 10, lh = 14;
  const maxW = W - M * 2;
  let page = pdf.addPage([W, H]);
  let y = H - M;
  const ink = rgb(0.1, 0.13, 0.19), grey = rgb(0.45, 0.5, 0.57);
  const newPage = () => { page = pdf.addPage([W, H]); y = H - M; };
  // Helvetica only encodes WinAnsi (Latin-1); map common symbols and drop the rest so drawText never throws.
  const ansi = (t: string) =>
    String(t ?? '')
      .replace(/[\u0000-\u001f]/g, ' ')
      .replace(/\u20b9/g, 'Rs.')
      .replace(/[\u2018\u2019\u201a\u2032]/g, "'")
      .replace(/[\u201c\u201d\u201e\u2033]/g, '"')
      .replace(/[\u2013\u2014\u2212]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/[\u00a0\u2007\u202f]/g, ' ')
      .replace(/[^\u0000-\u00ff]/g, '')   // drop glyphs Helvetica can't encode (e.g. Devanagari) rather than printing '?'
      .replace(/[ \t]{2,}/g, ' ');
  const wrap = (t: string, f: typeof font, sz: number): string[] => {
    const out: string[] = [];
    for (const raw of ansi(t).split(/\r?\n/)) {
      let cur = '';
      for (const w of raw.split(/\s+/)) {
        const t2 = cur ? `${cur} ${w}` : w;
        if (f.widthOfTextAtSize(t2, sz) > maxW && cur) { out.push(cur); cur = w; } else cur = t2;
      }
      out.push(cur);
    }
    return out;
  };
  const line = (t: string, f = font, sz = size, color = ink) => {
    if (y < M + lh) newPage();
    page.drawText(ansi(t), { x: M, y, size: sz, font: f, color });
    y -= lh;
  };
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (i > 0) { y -= 6; if (y < M + lh * 4) newPage(); }
    line(`From: ${m.from ? `${m.from.name ? `${m.from.name} ` : ''}<${m.from.address}>` : '—'}`, bold, size, ink);
    if (m.to.length) for (const l of wrap(`To: ${m.to.map((x) => x.address).join(', ')}`, font, 9)) line(l, font, 9, grey);
    if (m.cc.length) for (const l of wrap(`Cc: ${m.cc.map((x) => x.address).join(', ')}`, font, 9)) line(l, font, 9, grey);
    line(`Date: ${m.date ?? '—'}`, font, 9, grey);
    for (const l of wrap(`Subject: ${m.subject || '(no subject)'}`, bold, size)) line(l, bold, size, ink);
    y -= 4;
    const bodyText = messageBody(m);
    for (const l of wrap(bodyText, font, size)) line(l, font, size, ink);
    if (m.attachments.filter((a) => !a.inline).length) line(`Attachments: ${m.attachments.filter((a) => !a.inline).map((a) => a.filename).join(', ')}`, font, 9, grey);
    y -= 6;
    if (y < M + lh * 2) newPage();
    page.drawLine({ start: { x: M, y: y + 2 }, end: { x: W - M, y: y + 2 }, thickness: 0.5, color: rgb(0.85, 0.88, 0.92) });
    y -= 8;
  }
  return pdf.save();
}

/** After a send, save recipients as contacts on the account and link them to the invoice / deal / order / project. Best-effort. */
async function mapRecipientsToContacts(ctx: RecordCtx, inv: Sendable, emails: string[]): Promise<{ created: number; linked: number }> {
  if (!inv.account_id) return { created: 0, linked: 0 };
  const uniq = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@')))];
  let created = 0;
  let firstContactId: string | null = null;
  for (const email of uniq) {
    const existing = await ctx.tx.one<{ id: string }>(`select id from contacts where tenant_id = $1 and account_id = $2 and lower(email) = $3 and deleted_at is null limit 1`, [ctx.tenantId, inv.account_id, email]);
    let contactId = existing?.id ?? null;
    if (!contactId) {
      const local = email.split('@')[0]!.replace(/[._-]+/g, ' ').trim();
      const parts = local.split(' ').filter(Boolean);
      const r = await createRecord(ctx, 'contact', {
        first_name: parts.length > 1 ? parts.slice(0, -1).join(' ') : parts[0] || null,
        last_name: parts.length > 1 ? parts[parts.length - 1] : (parts[0] || email),
        email,
        account_id: inv.account_id,
      }, { bypassPermissions: true });
      contactId = r.record.id;
      created++;
    }
    if (!firstContactId) firstContactId = contactId;
  }
  // link the primary contact to the invoice / deal / order where none is set yet
  let linked = 0;
  if (firstContactId) {
    if (!inv.contact_id) { await ctx.tx.query(`update invoices set contact_id = $3 where tenant_id = $1 and id = $2 and contact_id is null`, [ctx.tenantId, inv.id, firstContactId]); linked++; }
    if (inv.deal_id) { const r = await ctx.tx.query<{ id: string }>(`update deals set contact_id = $3 where tenant_id = $1 and id = $2 and contact_id is null returning id`, [ctx.tenantId, inv.deal_id, firstContactId]); if (r.length) linked++; }
    if (inv.sales_order_id) { const r = await ctx.tx.query<{ id: string }>(`update sales_orders set contact_id = $3 where tenant_id = $1 and id = $2 and contact_id is null returning id`, [ctx.tenantId, inv.sales_order_id, firstContactId]); if (r.length) linked++; }
  }
  // a timeline note on the account and the project (project has no contact column)
  const label = `Contacts from invoice ${inv.invoice_number ?? ''}: ${uniq.join(', ')}`;
  await ctx.tx.query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'account',$3)`, [ctx.tenantId, label, inv.account_id]);
  if (inv.project_id) await ctx.tx.query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'project',$3)`, [ctx.tenantId, label, inv.project_id]);
  return { created, linked };
}

/** Sends the invoice by email with the PDF attached, plus any chosen mail-thread attachments; optionally maps recipients to contacts. */
export async function sendInvoiceEmail(
  ctx: RecordCtx,
  env: Env,
  origin: string,
  id: string,
  input: { to: string[]; cc?: string[]; message?: string | null; subject?: string | null; body?: string | null; extraAttachments?: MailAttachment[]; mapContacts?: boolean; invoicePdf?: string | null; pdfName?: string | null },
) {
  const inv = await loadSendable(ctx, id);
  const to = [...new Set(input.to.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!to.length) throw badRequest('Add at least one email address');
  const cc = [...new Set((input.cc ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean))].filter((e) => !to.includes(e));
  const company = await letterhead(ctx);
  const token = await docToken(env, ctx.tenantId, 'invoice', id);
  const viewUrl = `${origin}/doc/${token}`;
  // Prefer the browser-rendered PDF the client sends (identical to the on-screen preview and the
  // DSC-signed PDF). Fall back to the server renderer only when none is supplied (e.g. scheduled sends).
  const pdf = input.invoicePdf ? { base64: input.invoicePdf, filename: (input.pdfName || `${String(inv.invoice_number ?? 'invoice').replace(/[\\/]/g, '-')}.pdf`) } : await invoicePdfBase64(ctx, env, origin, id);
  const amount = inv.balance_due > 0 ? inv.balance_due : inv.grand_total;
  const num = inv.invoice_number ?? 'Invoice';
  const greeting = inv.buyer_name ? `Dear ${inv.buyer_name},` : 'Hello,';
  const body = (input.body ?? '').trim() || `${greeting}\n\nPlease find attached invoice ${num} for ${money2(amount, inv.currency)}.${input.message ? `\n\n${input.message.trim()}` : ' We appreciate your business and look forward to your payment by the due date.'}`;
  const def = renderInvoiceEmail(inv, company, viewUrl, body);
  const subject = (input.subject ?? '').trim() || def.subject;
  const attachments: MailAttachment[] = [{ filename: pdf.filename, content: pdf.base64 }, ...(input.extraAttachments ?? [])];
  const ok = await sendPlatformMail(env, {
    to,
    cc: cc.length ? cc : undefined,
    replyTo: company.email || undefined,
    fromName: company.name,
    subject,
    html: def.html,
    text: def.text,
    attachments,
  });
  if (!ok) throw badRequest('The email could not be sent (is the mail key set up in Settings?)');
  const extra = (input.extraAttachments?.length ?? 0) > 0 ? ` + ${input.extraAttachments!.length} thread attachment(s)` : '';
  await ctx.tx.query(
    `insert into activities (tenant_id, kind, subject, body, related_object, related_id) values ($1,'system',$2,$3,'invoice',$4)`,
    [ctx.tenantId, `Invoice emailed to ${[...to, ...cc].join(', ')}`, `${num} · ${money2(amount, inv.currency)} · PDF attached${extra}`, id],
  );
  let mapped = { created: 0, linked: 0 };
  if (input.mapContacts) {
    try { mapped = await mapRecipientsToContacts(ctx, inv, [...to, ...cc]); } catch (e) { console.error(JSON.stringify({ level: 'warn', msg: 'mapping invoice recipients to contacts failed', error: (e as Error).message })); }
  }
  return { sent: to, cc, channel: 'email' as const, mapped };
}

const esc = (s: string) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);

/** Sends the invoice over WhatsApp to a chosen number, via an approved utility template (with the PDF
 *  as the template's document header when it has one) or free text within the 24-hour window. */
export async function sendInvoiceWhatsapp(ctx: RecordCtx, env: Env, origin: string, id: string, input: { to: string; templateId?: string | null; values?: string[] }) {
  const inv = await loadSendable(ctx, id);
  const to = waNumber(input.to);
  if (!to) throw badRequest('Enter a valid mobile number with country code');
  const acc = await whatsappAccount(ctx.tx, ctx.tenantId, null);
  const token = await docToken(env, ctx.tenantId, 'invoice', id);
  const viewUrl = `${origin}/doc/${token}`;
  const pdfUrl = `${origin}/api/public/docs/${token}/pdf`;
  const amount = inv.balance_due > 0 ? inv.balance_due : inv.grand_total;
  const num = inv.invoice_number ?? 'Invoice';

  const allowed = await canContact(ctx.tx, ctx.tenantId, 'whatsapp', to, { marketing: false, consent: null });
  if (!allowed.ok) throw badRequest(allowed.reason === 'opted_out' ? 'This number opted out of WhatsApp messages' : 'This number must not be contacted');

  let content: Parameters<typeof sendWa>[3];
  let preview: string;
  let templateId: string | null = null;
  if (input.templateId) {
    const tpl = await ctx.tx.one<TemplateRow>(`select * from wa_templates where tenant_id = $1 and id = $2 and channel_account_id = $3`, [ctx.tenantId, input.templateId, acc.id]);
    if (!tpl) throw notFound('Template not found');
    if (tpl.status !== 'APPROVED') throw badRequest('That WhatsApp template is not approved yet');
    // fill any blank body variables with sensible invoice values; a document header carries the PDF
    const defaults = [num, money(amount, inv.currency), viewUrl];
    const values = Array.from({ length: tpl.variable_count }, (_, i) => String(input.values?.[i] ?? '').trim() || defaults[i] || viewUrl);
    const headerMedia = tpl.header_type === 'document' ? { type: 'document' as const, link: pdfUrl, filename: `Invoice-${num}.pdf` } : null;
    content = { type: 'template', template: templatePayload(tpl, values, headerMedia) };
    preview = `Template ${tpl.name}: invoice ${num}`;
    templateId = tpl.id;
  } else {
    const conv = await ctx.tx.one<{ last_inbound_at: Date | null }>(`select last_inbound_at from conversations where tenant_id = $1 and channel_account_id = $2 and address = $3`, [ctx.tenantId, acc.id, to]);
    if (!windowOpen(conv?.last_inbound_at ?? null)) throw badRequest('The customer has not messaged in the last 24 hours, so WhatsApp requires an approved template. Choose one above.');
    const text = `Invoice ${num} for ${money(amount, inv.currency)}.\nView & pay: ${viewUrl}\nPDF: ${pdfUrl}`;
    content = { type: 'text', text };
    preview = text;
  }

  const conv = await upsertConversation(ctx.tx, ctx.tenantId, acc, to, { direction: 'out', preview, related: { object: 'invoice', id }, owner: ctx.principal.user.id });
  const msg = await ctx.tx.one<{ id: string }>(
    `insert into messages (tenant_id, channel_account_id, channel, direction, to_addr, body, status, related_object, related_id, conversation_id, template_id, purpose)
     values ($1,$2,'whatsapp','out',$3,$4,'queued','invoice',$5,$6,$7,'transactional') returning id`,
    [ctx.tenantId, acc.id, to, preview, id, conv.id, templateId],
  );
  try {
    const externalId = await sendWa(env, acc, to, content, null);
    await ctx.tx.query(`update messages set status = 'sent', external_id = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, msg!.id, externalId]);
  } catch (e) {
    await ctx.tx.query(`update messages set status = 'failed', error = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, msg!.id, (e as Error).message.slice(0, 500)]);
    throw badRequest(`WhatsApp could not send it: ${(e as Error).message.slice(0, 160)}`);
  }
  await ctx.tx.query(`insert into activities (tenant_id, kind, subject, body, related_object, related_id) values ($1,'system',$2,$3,'invoice',$4)`, [ctx.tenantId, `Invoice sent on WhatsApp to ${to}`, `${num} · ${money(amount, inv.currency)}`, id]);
  return { sent: [to], channel: 'whatsapp' as const };
}

/**
 * Auto-sends a freshly issued recurring invoice over the channels the profile asked for. Best-effort:
 * a send failure is logged on the invoice's timeline but never rolls back the (already issued) invoice.
 * Scheduled runs have no request, so the link base comes from APP_HOST.
 */
export async function autoSendInvoice(ctx: RecordCtx, env: Env, id: string, autoSend?: { email?: boolean; whatsapp?: boolean; waTemplateId?: string | null } | null) {
  if (!autoSend || (!autoSend.email && !autoSend.whatsapp)) return;
  const origin = env.APP_HOST ? `https://${env.APP_HOST}` : null;
  if (!origin) return; // no public base configured (e.g. local dev): nothing to link to
  const note = async (msg: string) => {
    await ctx.tx.query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'invoice',$3)`, [ctx.tenantId, msg.slice(0, 200), id]).catch(() => {});
  };
  const r = await invoiceRecipients(ctx, id).catch(() => null);
  if (!r) return;
  if (autoSend.email) {
    const to = [...new Set([r.buyerEmail, ...r.contacts.map((c) => c.email)].filter(Boolean) as string[])];
    if (to.length) await sendInvoiceEmail(ctx, env, origin, id, { to }).catch((e) => note(`Auto-email failed: ${(e as Error).message}`));
    else await note('Auto-email skipped: no email on file for the customer');
  }
  if (autoSend.whatsapp && autoSend.waTemplateId) {
    const to = r.buyerPhone;
    if (to) await sendInvoiceWhatsapp(ctx, env, origin, id, { to, templateId: autoSend.waTemplateId }).catch((e) => note(`Auto-WhatsApp failed: ${(e as Error).message}`));
    else await note('Auto-WhatsApp skipped: no mobile number on file for the customer');
  }
}

/**
 * Submits a ready-made "invoice" utility template to Meta for approval, matching how invoices are sent:
 * {{1}} invoice number, {{2}} amount, {{3}} view-&-pay link (the link page also serves the PDF). Meta
 * reviews it (usually minutes); once approved it appears in the template picker.
 */
export async function createInvoiceWaTemplate(ctx: RecordCtx, env: Env) {
  const acc = await whatsappAccount(ctx.tx, ctx.tenantId, null);
  return createTemplate(env, ctx.tx, ctx.tenantId, acc, {
    name: 'invoice_ready',
    language: 'en',
    category: 'UTILITY',
    header: null,
    // Meta rejects a body that starts or ends with a variable, so {{3}} is followed by a closing line
    body: 'Hello! Your invoice {{1}} for {{2}} is ready. You can view and pay it securely here: {{3}} — thank you for your business.',
    footer: null,
    examples: ['INV/26-27/0001', 'INR 1,200.00', 'https://sanchalan.hrpai.in/doc/sample'],
    buttons: [],
  });
}

/** WhatsApp templates the workspace can use to send an invoice (approved), plus any still in review. */
export async function invoiceWaTemplates(ctx: RecordCtx) {
  const acc = await whatsappAccount(ctx.tx, ctx.tenantId, null).catch(() => null);
  if (!acc) return { account: false as const, templates: [], pending: [] };
  // only UTILITY templates: an invoice is a transactional message, so marketing templates (which need
  // promotional opt-in) must not be offered here
  const rows = await ctx.tx.query<{ id: string; name: string; category: string; status: string; variable_count: number; header_type: string | null; body_text: string | null; rejected_reason: string | null }>(
    `select id, name, category, status, variable_count, header_type, body_text, rejected_reason from wa_templates where tenant_id = $1 and channel_account_id = $2 and category = 'UTILITY' and status <> 'DELETED' order by name`,
    [ctx.tenantId, acc.id],
  );
  return {
    account: true as const,
    templates: rows.filter((r) => r.status === 'APPROVED'),
    // templates awaiting (or refused) Meta approval, so the UI can show why they aren't selectable yet
    pending: rows.filter((r) => r.status !== 'APPROVED').map((r) => ({ name: r.name, status: r.status, reason: r.rejected_reason })),
  };
}
