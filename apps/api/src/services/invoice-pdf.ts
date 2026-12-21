/**
 * A clean, professional A4 PDF of an invoice, built with pdf-lib (no headless browser). Used for the
 * email attachment and the WhatsApp document. The layout mirrors the on-screen invoice: company
 * letterhead, bill-to, a line-items table, totals and pay/bank details.
 *
 * Note: the standard PDF fonts (Helvetica) cannot draw ₹ or €, so amounts use a safe prefix
 * ("Rs." / currency code / "$") rather than a symbol — this never throws on an unknown glyph.
 */
import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { Env } from '../env';
import { renderDocPdf } from './doc-render';
import { getInvoice } from './billing';
import type { RecordCtx } from './records';

const A4: [number, number] = [595.28, 841.89];
const M = 40; // page margin
const INK = rgb(0.09, 0.12, 0.18);
const MUTED = rgb(0.42, 0.47, 0.54);
const BRAND = rgb(0.0, 0.42, 0.52);
const LINE = rgb(0.8, 0.84, 0.88);
const HEAD_BG = rgb(0.12, 0.26, 0.42);

const sym = (currency: string) => (currency === 'INR' ? 'Rs. ' : currency === 'USD' ? '$ ' : `${currency} `);
const money = (n: number, currency: string) => `${sym(currency)}${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (d?: string | null) => (d ? new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '');

/** Truncate text to fit a column width (so a long line never overflows its cell). */
function clip(font: PDFFont, text: string, size: number, maxW: number): string {
  let t = String(text ?? '');
  if (font.widthOfTextAtSize(t, size) <= maxW) return t;
  while (t.length > 1 && font.widthOfTextAtSize(`${t}…`, size) > maxW) t = t.slice(0, -1);
  return `${t}…`;
}

export async function invoicePdf(ctx: RecordCtx, env: Env | null, origin: string | null, id: string): Promise<{ bytes: Uint8Array; filename: string }> {
  // Prefer Browser Rendering of the same template the preview uses; fall back to the pdf-lib layout.
  if (env?.BROWSER && origin) {
    try {
      const bytes = await renderDocPdf(env, origin, ctx.tenantId, 'invoice', id);
      const n = await ctx.tx.one<{ n: string | null }>(`select invoice_number as n from invoices where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
      return { bytes, filename: `Invoice-${String(n?.n ?? id).replace(/[^A-Za-z0-9._-]/g, '-')}.pdf` };
    } catch (e) {
      console.error(JSON.stringify({ level: 'warn', msg: 'browser render of invoice PDF failed; using pdf-lib fallback', error: (e as Error).message }));
    }
  }
  const d = await getInvoice(ctx, id);
  const inv = d.invoice as Record<string, any>;
  const company = d.company as Record<string, any>;
  const lines = d.lines as Record<string, any>[];
  const currency = String(inv.currency || 'INR');
  const isExport = currency !== 'INR';

  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);
  let page = pdf.addPage(A4);
  const W = A4[0];
  let y = A4[1] - M;

  const text = (s: string, x: number, yy: number, o: { size?: number; font?: PDFFont; color?: ReturnType<typeof rgb>; align?: 'left' | 'right'; maxW?: number } = {}) => {
    const f = o.font ?? font;
    const size = o.size ?? 9;
    let str = o.maxW ? clip(f, s, size, o.maxW) : s;
    const w = f.widthOfTextAtSize(str, size);
    page.drawText(str, { x: o.align === 'right' ? x - w : x, y: yy, size, font: f, color: o.color ?? INK });
  };

  // ---- letterhead
  text(String(company.name ?? ''), M, y, { size: 16, font: bold, color: BRAND });
  text('TAX INVOICE', W - M, y, { size: 16, font: bold, color: BRAND, align: 'right' });
  y -= 15;
  if (inv.status === 'draft') text('(DRAFT)', W - M, y, { size: 11, font: bold, color: MUTED, align: 'right' });
  const addr = [company.address, company.country].filter(Boolean).join(' · ');
  if (addr) { text(addr, M, y, { size: 8, color: MUTED, maxW: 300 }); }
  y -= 11;
  const contact = [company.phone, company.email, company.website].filter(Boolean).join(' · ');
  if (contact) text(contact, M, y, { size: 8, color: MUTED, maxW: 300 });
  y -= 11;
  if (company.gstin) text(`GSTIN: ${company.gstin}${company.state ? ` · ${company.state}` : ''}`, M, y, { size: 8, color: MUTED, maxW: 300 });

  // ---- meta box (right)
  const metaRows: [string, string][] = [
    ['Invoice #', String(inv.invoice_number ?? 'DRAFT')],
    ['Date', fmtDate(inv.invoice_date)],
  ];
  if (inv.payment_terms && inv.payment_terms !== 'custom') metaRows.push(['Terms', String(inv.payment_terms).replace(/_/g, ' ').replace('net ', 'Net ')]);
  if (inv.due_date) metaRows.push(['Due date', fmtDate(inv.due_date)]);
  let my = A4[1] - M - 30;
  for (const [k, v] of metaRows) { text(k, W - M - 150, my, { size: 8, color: MUTED }); text(v, W - M, my, { size: 8, font: bold, align: 'right' }); my -= 12; }

  y = Math.min(y, my) - 14;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: BRAND });
  y -= 18;

  // ---- bill to
  text('BILL TO', M, y, { size: 7.5, font: bold, color: MUTED });
  text('SUBJECT', W / 2, y, { size: 7.5, font: bold, color: MUTED });
  y -= 13;
  const billName = String(inv.buyer_name ?? d.account?.name ?? '—');
  text(billName, M, y, { size: 10, font: bold, maxW: W / 2 - M - 10 });
  const billLines = [inv.buyer_address, inv.buyer_country, inv.buyer_state ? `State: ${inv.buyer_state}` : '', inv.buyer_gstin ? `GSTIN: ${inv.buyer_gstin}` : ''].map((x) => String(x ?? '').trim()).filter(Boolean);
  // subject wrapped across up to 3 lines on the right
  const subject = String(inv.subject ?? '').trim() || lines.map((l) => l.name).slice(0, 3).join(', ');
  const subjWords = subject.split(/\s+/);
  const subjLines: string[] = [];
  let cur = '';
  for (const w of subjWords) { const t = cur ? `${cur} ${w}` : w; if (font.widthOfTextAtSize(t, 9) > W / 2 - M - 10 && cur) { subjLines.push(cur); cur = w; } else cur = t; if (subjLines.length >= 3) break; }
  if (cur && subjLines.length < 3) subjLines.push(cur);
  let by = y;
  for (const l of billLines) { by -= 12; text(l, M, by, { size: 8.5, color: MUTED, maxW: W / 2 - M - 10 }); }
  let sy = y;
  for (const l of subjLines) { text(l, W / 2, sy, { size: 9, color: INK, maxW: W / 2 - M - 10 }); sy -= 12; }
  y = Math.min(by, sy) - 18;

  // ---- table header
  const cols = { num: M + 4, item: M + 24, hsn: 300, qty: 360, rate: 410, tax: 460, gst: 500, amt: W - M - 4 };
  page.drawRectangle({ x: M, y: y - 4, width: W - 2 * M, height: 18, color: HEAD_BG });
  const th = (s: string, x: number, align: 'left' | 'right' = 'left') => text(s, x, y + 2, { size: 8, font: bold, color: rgb(1, 1, 1), align });
  th('#', cols.num); th('Item', cols.item); th('HSN/SAC', cols.hsn); th('Qty', cols.qty, 'right'); th('Rate', cols.rate, 'right'); th('Taxable', cols.tax, 'right'); th('GST', cols.gst, 'right'); th('Amount', cols.amt, 'right');
  y -= 22;

  // ---- line rows
  let n = 1;
  for (const l of lines) {
    if (y < 150) { page = pdf.addPage(A4); y = A4[1] - M; }
    text(String(n++), cols.num, y, { size: 9 });
    text(String(l.name ?? ''), cols.item, y, { size: 9, font: bold, maxW: cols.hsn - cols.item - 6 });
    text(String(l.hsnSac ?? ''), cols.hsn, y, { size: 8, color: MUTED });
    text(`${l.quantity}${l.unit ? ` ${l.unit}` : ''}`, cols.qty, y, { size: 8.5, align: 'right' });
    text(money(l.unitPrice, currency), cols.rate, y, { size: 8.5, align: 'right' });
    text(money(l.lineSubtotal, currency), cols.tax, y, { size: 8.5, align: 'right' });
    text(`${l.taxRate}%`, cols.gst, y, { size: 8.5, align: 'right' });
    text(money(l.lineTotal, currency), cols.amt, y, { size: 9, align: 'right' });
    if (l.description) { y -= 11; text(String(l.description), cols.item, y, { size: 7.5, color: MUTED, maxW: cols.qty - cols.item - 20 }); }
    y -= 15;
    page.drawLine({ start: { x: M, y: y + 6 }, end: { x: W - M, y: y + 6 }, thickness: 0.5, color: LINE });
  }

  // ---- totals
  y -= 10;
  const tRow = (k: string, v: string, b = false) => { text(k, W - M - 150, y, { size: b ? 10 : 9, font: b ? bold : font, color: b ? BRAND : MUTED }); text(v, W - M, y, { size: b ? 10 : 9, font: b ? bold : font, align: 'right', color: b ? BRAND : INK }); y -= 15; };
  tRow('Subtotal', money(inv.subtotal ?? 0, currency));
  if (Number(inv.tax_total ?? 0) > 0) tRow(isExport ? 'IGST' : 'GST', money(inv.tax_total ?? 0, currency));
  if (Number(inv.round_off ?? 0)) tRow('Round off', money(inv.round_off ?? 0, currency));
  page.drawLine({ start: { x: W - M - 160, y: y + 8 }, end: { x: W - M, y: y + 8 }, thickness: 0.5, color: LINE });
  tRow('Total', money(inv.grand_total ?? 0, currency), true);

  // ---- pay / bank details
  y -= 6;
  if (isExport) text('Export of services under LUT — zero-rated (no GST).', M, y, { size: 8, color: MUTED, maxW: 320 });
  y -= 12;
  const bank = String(d.bankDetails ?? '').trim();
  if (bank) for (const l of bank.split('\n').slice(0, 6)) { text(l, M, y, { size: 7.5, color: MUTED, maxW: 320 }); y -= 10; }
  if (d.razorpay?.url) { text(`Pay online: ${d.razorpay.url}`, M, y, { size: 7.5, color: BRAND, maxW: 320 }); y -= 10; }

  // ---- signatory
  text(`For ${company.name ?? ''}`, W - M, Math.max(y, 70), { size: 9, align: 'right' });
  text('Authorised signatory', W - M, Math.max(y, 70) - 40, { size: 8, color: MUTED, align: 'right' });

  const bytes = await pdf.save();
  const filename = `Invoice-${String(inv.invoice_number ?? id).replace(/[^A-Za-z0-9._-]/g, '-')}.pdf`;
  return { bytes, filename };
}

/** The PDF as a base64 string (for the Resend attachment API). */
export async function invoicePdfBase64(ctx: RecordCtx, env: Env, origin: string | null, id: string): Promise<{ base64: string; filename: string }> {
  const { bytes, filename } = await invoicePdf(ctx, env, origin, id);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return { base64: btoa(bin), filename };
}
