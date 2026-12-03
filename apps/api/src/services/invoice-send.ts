/**
 * Sending an issued invoice to the customer over email (a professional HTML mail with the invoice
 * summary, a view-&-pay link and the PDF attached) and over WhatsApp (an approved utility template,
 * or free text within the 24-hour window, carrying the same link). The recipient list is drawn from
 * the customer's contacts; the sender can also type a fresh address or number.
 */
import { badRequest, notFound } from '../lib/errors';
import { sendPlatformMail } from './mailer';
import { invoicePdfBase64 } from './invoice-pdf';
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
}

async function loadSendable(ctx: RecordCtx, id: string): Promise<Sendable> {
  const row = await ctx.tx.one<Sendable>(
    `select i.id, i.invoice_number, i.status, i.doc_type, i.currency, i.grand_total::float8 as grand_total,
            i.balance_due::float8 as balance_due, i.buyer_name, i.account_id,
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

/** Sends the invoice by email to one or more addresses, with the PDF attached. */
export async function sendInvoiceEmail(ctx: RecordCtx, env: Env, origin: string, id: string, input: { to: string[]; cc?: string[]; message?: string | null }) {
  const inv = await loadSendable(ctx, id);
  const to = [...new Set(input.to.map((e) => e.trim().toLowerCase()).filter(Boolean))];
  if (!to.length) throw badRequest('Add at least one email address');
  const company = await letterhead(ctx);
  const token = await docToken(env, ctx.tenantId, 'invoice', id);
  const viewUrl = `${origin}/doc/${token}`;
  const pdf = await invoicePdfBase64(ctx, env, id);
  const amount = inv.balance_due > 0 ? inv.balance_due : inv.grand_total;
  const num = inv.invoice_number ?? 'Invoice';
  const greeting = inv.buyer_name ? `Dear ${inv.buyer_name},` : 'Hello,';
  const note = (input.message ?? '').trim();
  const brand = '#0b6b85';
  const html = `<!doctype html><html><body style="margin:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1a2230">
  <div style="max-width:600px;margin:0 auto;padding:24px">
    <div style="background:#fff;border:1px solid #e3e8ee;border-radius:10px;overflow:hidden">
      <div style="background:${brand};color:#fff;padding:18px 24px"><div style="font-size:18px;font-weight:bold">${esc(company.name)}</div><div style="font-size:12px;opacity:.85">Tax Invoice ${esc(num)}</div></div>
      <div style="padding:24px">
        <p style="margin:0 0 12px">${esc(greeting)}</p>
        <p style="margin:0 0 16px;line-height:1.5">Please find attached invoice <b>${esc(num)}</b>${inv.buyer_name ? '' : ''} for <b>${money(amount, inv.currency)}</b>. ${note ? esc(note) : 'We appreciate your business and look forward to your payment by the due date.'}</p>
        <table style="width:100%;border-collapse:collapse;margin:8px 0 18px;font-size:14px">
          <tr><td style="padding:6px 0;color:#5a6472">Invoice</td><td style="padding:6px 0;text-align:right;font-weight:bold">${esc(num)}</td></tr>
          <tr><td style="padding:6px 0;color:#5a6472">Amount ${inv.balance_due > 0 && inv.balance_due !== inv.grand_total ? 'due' : 'payable'}</td><td style="padding:6px 0;text-align:right;font-weight:bold">${money(amount, inv.currency)}</td></tr>
        </table>
        <a href="${viewUrl}" style="display:inline-block;background:${brand};color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-weight:bold">View &amp; pay invoice</a>
        <p style="margin:18px 0 0;font-size:12px;color:#8a929e">The invoice PDF is attached. If the button doesn't work, open: <a href="${viewUrl}" style="color:${brand}">${esc(viewUrl)}</a></p>
      </div>
      <div style="border-top:1px solid #eef1f5;padding:14px 24px;font-size:12px;color:#8a929e">${esc(company.name)}${company.email ? ` · ${esc(company.email)}` : ''}${company.phone ? ` · ${esc(company.phone)}` : ''}</div>
    </div>
  </div></body></html>`;
  const textBody = `${greeting}\n\nPlease find attached invoice ${num} for ${money(amount, inv.currency)}.${note ? `\n\n${note}` : ''}\n\nView & pay: ${viewUrl}\n\n${company.name}`;
  const ok = await sendPlatformMail(env, {
    to,
    cc: input.cc?.length ? input.cc : undefined,
    replyTo: company.email || undefined,
    fromName: company.name,
    subject: `Invoice ${num} from ${company.name} — ${money(amount, inv.currency)}`,
    html,
    text: textBody,
    attachments: [{ filename: pdf.filename, content: pdf.base64 }],
  });
  if (!ok) throw badRequest('The email could not be sent (is the mail key set up in Settings?)');
  await ctx.tx.query(
    `insert into activities (tenant_id, kind, subject, body, related_object, related_id) values ($1,'system',$2,$3,'invoice',$4)`,
    [ctx.tenantId, `Invoice emailed to ${to.join(', ')}`, `${num} · ${money(amount, inv.currency)} · PDF attached`, id],
  );
  return { sent: to, channel: 'email' as const };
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
