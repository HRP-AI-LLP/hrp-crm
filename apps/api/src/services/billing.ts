/**
 * GST billing.
 *
 *  draft ──issue──▶ issued ──payments──▶ partially_paid ─▶ paid
 *    │                 └──cancel (no payments / credit notes)──▶ cancelled
 *    └─ lines editable; numbers are assigned only at issue (gap-free FY series)
 *
 * Tax: place of supply (customer state) vs the seller's state decides CGST+SGST or IGST. Buyer
 * and seller details are snapshotted at issue; the database refuses later edits of an issued
 * document (only payment state, e-invoice details and cancellation may change).
 */
import { rateForDoc } from '../lib/fx';
import { repost } from './books/posting';
import { financialYear, hasAdmin, objectPerm, splitTax, stateCode, stateName, supplyType, validGstin } from '@synapse/shared';
import { z } from 'zod';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors';
import { assertSameCurrency } from './books/ledger';
import { releaseInvoice } from './project-links';
import { assertApproved, reevaluate } from './approvals';
import { enabledApps } from './apps';
import { assertProducts } from './lines';
import { nextFyNumber } from './numbering';
import { computeLines, letterhead, type LineInput } from './quotes';
import { dueFromTerms, generateProjectCode } from './hooks';
import { createRecord, loadRow, Params, type RecordCtx, type RecordEvent, readRowSystem, toDto, visibilityWhere } from './records';
import { retentionFromReceipt, retentionOnVoid } from './books/deposits';
import type { TallyLedgers } from './gst-exports';

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export interface BillingSettings {
  invoicePrefix: string;
  creditNotePrefix: string;
  receiptPrefix: string;
  dueDays: number;
  roundOff: boolean;
  /** automatic payment-due reminders to customers (email + WhatsApp). On by default. */
  paymentReminders: boolean;
  bankDetails: string;
  /** UPI ID printed as a pay-by-QR on invoices (no gateway needed) */
  upiVpa: string;
  upiPayee: string;
  /** a Razorpay payment page / link printed on invoices for card & international payment */
  razorpayUrl: string;
  /** saved signature put on every invoice when it is issued */
  autoSignId: string;
  /** a DSC (.pfx) certificate that digitally signs each invoice automatically when it is issued */
  autoDscCertId: string;
  /** generate the GST e-invoice (IRN + QR) automatically when an invoice is issued — needs a configured GSP */
  autoEinvoice: boolean;
  /** default Notes printed on every new invoice (e.g. "Thanks for your business.") */
  defaultNotes: string;
  /** default Terms & Conditions printed on every new invoice */
  defaultTerms: string;
  ledgers: TallyLedgers;
}

export async function billingSettings(ctx: RecordCtx): Promise<BillingSettings> {
  const r = await ctx.tx.one<{ b: Partial<BillingSettings> | null }>(`select settings -> 'billing' as b from tenants where id = $1`, [ctx.tenantId]);
  const b = r?.b ?? {};
  return {
    invoicePrefix: b.invoicePrefix || 'INV',
    creditNotePrefix: b.creditNotePrefix || 'CN',
    receiptPrefix: b.receiptPrefix || 'RCPT',
    dueDays: Number.isFinite(Number(b.dueDays)) ? Number(b.dueDays) : 15,
    roundOff: b.roundOff !== false,
    paymentReminders: b.paymentReminders !== false,
    bankDetails: b.bankDetails ?? '',
    upiVpa: b.upiVpa ?? '',
    upiPayee: b.upiPayee ?? '',
    razorpayUrl: b.razorpayUrl ?? '',
    autoSignId: b.autoSignId ?? '',
    autoDscCertId: b.autoDscCertId ?? '',
    autoEinvoice: b.autoEinvoice === true,
    defaultNotes: b.defaultNotes ?? '',
    defaultTerms: b.defaultTerms ?? '',
    ledgers: {
      sales: 'Sales', cgst: 'Output CGST', sgst: 'Output SGST', igst: 'Output IGST', roundOff: 'Round Off', bank: 'Bank',
      tds: 'TDS Receivable', gstTds: 'GST TDS Receivable', ld: 'Liquidated Damages', retention: 'Retention Money Receivable', bankCharges: 'Bank Charges',
      ...(b.ledgers ?? {}),
    },
  };
}

interface InvLineRow {
  id: string;
  position: number;
  product_id: string | null;
  order_line_id: string | null;
  name: string;
  description: string | null;
  hsn_sac: string | null;
  unit: string | null;
  is_service: boolean;
  quantity: string;
  unit_price: string;
  discount_pct: string;
  tax_rate: string;
  line_subtotal: string;
  line_tax: string;
  line_total: string;
  line_cgst: string;
  line_sgst: string;
  line_igst: string;
}

const lineDto = (l: InvLineRow) => ({
  id: l.id,
  position: l.position,
  productId: l.product_id,
  orderLineId: l.order_line_id,
  name: l.name,
  description: l.description,
  hsnSac: l.hsn_sac,
  unit: l.unit,
  isService: l.is_service,
  quantity: Number(l.quantity),
  unitPrice: Number(l.unit_price),
  discountPct: Number(l.discount_pct),
  taxRate: Number(l.tax_rate),
  lineSubtotal: Number(l.line_subtotal),
  lineTax: Number(l.line_tax),
  lineTotal: Number(l.line_total),
  cgst: Number(l.line_cgst),
  sgst: Number(l.line_sgst),
  igst: Number(l.line_igst),
});

export async function invoiceLines(ctx: RecordCtx, id: string) {
  return (await ctx.tx.query<InvLineRow>(`select * from invoice_lines where tenant_id = $1 and order_id = $2 order by position`, [ctx.tenantId, id])).map(lineDto);
}

/** Supply type for a draft from its place of supply and the company's state. */
async function taxContext(ctx: RecordCtx, row: Record<string, unknown>) {
  const company = await letterhead(ctx);
  const seller = stateCode(company.gstin) ?? stateCode(company.state);
  // A foreign-currency invoice is an export of services: place of supply is 96 (Other Country), so the
  // supply is zero-rated. Under a GST LUT it is billed without payment of tax (no IGST), which the zero
  // tax rate carried on its lines already reflects; the 'export' supply type then flows to GSTR-1 as a
  // zero-rated export and to the e-invoice as EXPWOP.
  if (row.currency && String(row.currency) !== 'INR') return { company, seller, pos: '96', type: supplyType(seller, '96') };
  let pos = stateCode(String(row.place_of_supply ?? '')) ?? stateCode(String(row.buyer_gstin ?? ''));
  if (!pos && row.account_id) {
    const a = await ctx.tx.one<{ state: string | null; gstin: string | null }>(`select state, gstin from accounts where tenant_id = $1 and id = $2`, [ctx.tenantId, row.account_id]);
    pos = stateCode(a?.gstin ?? null) ?? stateCode(a?.state ?? null);
  }
  pos ??= seller;
  return { company, seller, pos, type: supplyType(seller, pos) };
}

/** Recomputes lines' tax split and the header totals (draft only). */
async function recompute(ctx: RecordCtx, id: string, row: Record<string, unknown>) {
  const tc = await taxContext(ctx, row);
  const settings = await billingSettings(ctx);
  const lines = await invoiceLines(ctx, id);
  let cgst = 0;
  let sgst = 0;
  let igst = 0;
  for (const l of lines) {
    const s = splitTax(l.lineTax, tc.type);
    cgst += s.cgst;
    sgst += s.sgst;
    igst += s.igst;
    await ctx.tx.query(`update invoice_lines set line_cgst = $3, line_sgst = $4, line_igst = $5 where tenant_id = $1 and id = $2`, [ctx.tenantId, l.id, s.cgst, s.sgst, s.igst]);
  }
  const c = computeLines(lines.map((l) => ({ ...l, discountPct: l.discountPct, taxRate: l.taxRate })) as LineInput[], !!row.tax_inclusive);
  const exact = r2(c.subtotal - c.discountTotal + c.taxTotal);
  // round to the whole unit only for INR (rupee rounding); keep decimals for USD/EUR/etc.
  const total = settings.roundOff && String(row.currency ?? 'INR') === 'INR' ? Math.round(exact) : exact;
  await ctx.tx.query(
    `update invoices set subtotal = $3, discount_total = $4, taxable_total = $5, cgst_total = $6, sgst_total = $7, igst_total = $8, tax_total = $9,
            round_off = $10, grand_total = $11, max_discount_pct = $12, pos_code = $13, supply_type = $14
      where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id, c.subtotal, c.discountTotal, r2(c.subtotal - c.discountTotal), r2(cgst), r2(sgst), r2(igst), c.taxTotal, r2(total - exact), total, Math.max(0, ...lines.map((l) => l.discountPct)), tc.pos, tc.type],
  );
}

export async function getInvoice(ctx: RecordCtx, id: string) {
  const { obj, row } = await loadRow(ctx, 'invoice', id, 'read');
  const payments = await ctx.tx.query(
    `select p.id, p.payment_number, p.payment_date, p.mode, p.reference, a.amount::float8 as amount
       from payment_allocations a join payments p on p.tenant_id = a.tenant_id and p.id = a.payment_id
      where a.tenant_id = $1 and a.invoice_id = $2 and p.status = 'received' order by p.payment_date`,
    [ctx.tenantId, id],
  );
  const credits = await ctx.tx.query(
    `select id, invoice_number, status, grand_total::float8 as grand_total, invoice_date from invoices where tenant_id = $1 and original_invoice_id = $2 and deleted_at is null order by created_at`,
    [ctx.tenantId, id],
  );
  const account = row.account_id ? await ctx.tx.one<Record<string, unknown>>(`select id, name, gstin, address, city, state, pincode, country from accounts where tenant_id = $1 and id = $2`, [ctx.tenantId, row.account_id]) : null;
  const settings = await billingSettings(ctx);
  const company = await letterhead(ctx);
  // a Razorpay pay option: the open per-invoice link if one exists, else the workspace's Razorpay page
  const payLink = row.doc_type === 'tax_invoice' ? await ctx.tx.one<{ short_url: string }>(`select short_url from payment_links where tenant_id = $1 and invoice_id = $2 and status = 'created' and short_url is not null order by created_at desc limit 1`, [ctx.tenantId, id]) : null;
  return {
    invoice: { ...toDto(obj, row, ctx.principal.permissions), buyer_name: row.buyer_name, buyer_address: row.buyer_address, buyer_state: row.buyer_state, buyer_pincode: row.buyer_pincode, seller_gstin: row.seller_gstin, seller_state: row.seller_state, pos_code: row.pos_code, round_off: Number(row.round_off), ack_no: row.ack_no, ack_date: row.ack_date, irn_qr: row.irn_cancelled_at ? null : row.irn_qr, irn_cancelled_at: row.irn_cancelled_at, ewb_no: row.ewb_cancelled_at ? null : row.ewb_no, ewb_date: row.ewb_date, ewb_valid_until: row.ewb_valid_until, financial_year: row.financial_year, imported: !!row.imported, import_source: row.import_source ?? null, subject: row.subject ?? null, notes: row.notes ?? null, terms: row.terms ?? null, payment_terms: row.payment_terms ?? null, due_date: row.due_date ?? null, customer_ref: row.customer_ref ?? null, customer_ref_date: row.customer_ref_date ?? null, shipping_address: row.shipping_address ?? null, balance_due: Number(row.balance_due), subtotal: Number(row.subtotal), discount_total: Number(row.discount_total), tax_total: Number(row.tax_total) },
    lines: await invoiceLines(ctx, id),
    payments,
    credits,
    account,
    company,
    bankDetails: settings.bankDetails,
    // a pay-by-UPI QR: the structured UPI id, else one found in the bank details text.
    // shows on an INR tax invoice with an amount — the balance once issued, otherwise the total.
    // UPI settles only in INR, so it is never shown on a foreign-currency (export) invoice.
    upi: ((): { vpa: string; payee: string; amount: number; note: string } | null => {
      const vpa = settings.upiVpa || upiFromText(settings.bankDetails);
      if (!vpa || row.doc_type !== 'tax_invoice' || (row.currency && String(row.currency) !== 'INR')) return null;
      const amount = Number(row.balance_due) > 0 ? Number(row.balance_due) : Number(row.grand_total) > 0 ? Number(row.grand_total) : 0;
      if (amount <= 0 || row.status === 'cancelled') return null;
      // the payment reference: the invoice number once issued, else the customer name — never the "— invoice" record name
      const ref = String(row.invoice_number ?? '').trim() || String(row.buyer_name ?? account?.name ?? '').trim();
      return { vpa, payee: settings.upiPayee || company.name, amount, note: ref };
    })(),
    razorpay: ((): { url: string } | null => {
      const url = payLink?.short_url || settings.razorpayUrl;
      if (!url || row.doc_type !== 'tax_invoice' || Number(row.grand_total) <= 0 || row.status === 'cancelled') return null;
      return { url };
    })(),
  };
}

/** A UPI id written into free-text bank details, e.g. "UPI: name@bank". Prefers one labelled UPI. */
function upiFromText(text: string | null | undefined): string {
  if (!text) return '';
  const labelled = text.match(/upi[^A-Za-z0-9]{0,4}([A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,64})/i);
  if (labelled) return labelled[1]!;
  // a bare VPA, but not an e-mail address (skip common mail domains)
  const bare = text.match(/\b([A-Za-z0-9._-]{2,256}@[A-Za-z][A-Za-z0-9.-]{1,64})\b/);
  if (bare && !/\.(com|in|org|net|co|io|gov|edu)$/i.test(bare[1]!)) return bare[1]!;
  return '';
}

export async function saveInvoiceLines(ctx: RecordCtx, id: string, input: (LineInput & { orderLineId?: string | null; isService?: boolean })[], taxInclusive?: boolean): Promise<RecordEvent[]> {
  const { row } = await loadRow(ctx, 'invoice', id, 'update', true);
  if (row.status !== 'draft') throw badRequest('Issued invoices cannot be changed. Raise a credit note instead.');
  if (input.length > 300) throw badRequest('An invoice can have at most 300 lines');
  await assertProducts(ctx, input);
  if (taxInclusive !== undefined && taxInclusive !== !!row.tax_inclusive) {
    await ctx.tx.query(`update invoices set tax_inclusive = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, taxInclusive]);
    row.tax_inclusive = taxInclusive;
  }
  const c = computeLines(input, !!row.tax_inclusive);
  await ctx.tx.query(`delete from invoice_lines where tenant_id = $1 and order_id = $2`, [ctx.tenantId, id]);
  for (const [i, l] of c.lines.entries()) {
    const src = input[i]!;
    let isService = !!src.isService;
    if (src.productId && src.isService === undefined) {
      const p = await ctx.tx.one<{ product_type: string }>(`select product_type from products where tenant_id = $1 and id = $2`, [ctx.tenantId, src.productId]);
      isService = p?.product_type === 'service';
    }
    await ctx.tx.query(
      `insert into invoice_lines (tenant_id, order_id, position, product_id, order_line_id, name, description, hsn_sac, unit, is_service, quantity, unit_price, discount_pct, tax_rate, line_subtotal, line_tax, line_total)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
      [ctx.tenantId, id, l.position, l.productId ?? null, src.orderLineId ?? null, l.name, l.description ?? null, l.hsnSac ?? null, l.unit ?? null, isService, l.quantity, l.unitPrice, l.discountPct, l.taxRate, l.lineSubtotal, l.lineTax, l.lineTotal],
    );
  }
  await recompute(ctx, id, row);
  await reevaluate(ctx, 'invoice', id);
  return [{ objectKey: 'invoice', recordId: id, kind: 'updated', changes: { lines: [null, input.length] } }];
}

/** Re-derives the tax split after header changes (place of supply) on a draft. */
export async function refreshDraft(ctx: RecordCtx, id: string) {
  const row = await readRowSystem(ctx, 'invoice', id);
  if (row?.status === 'draft') await recompute(ctx, id, row);
}

/* ───────────── invoice header details (subject, terms, P.O.#, ship-to, notes/T&C) ───────────── */

export const detailsSchema = z.object({
  subject: z.string().trim().max(500).nullish(),
  poNumber: z.string().trim().max(100).nullish(),          // buyer's order / P.O. number -> customer_ref
  poDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(), // customer_ref_date
  paymentTerms: z.string().regex(/^(due_on_receipt|net_[0-9]{1,3}|end_of_month|end_of_next_month|custom)$/).nullish(),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(), // used when terms are custom; otherwise derived
  shippingAddress: z.string().trim().max(2000).nullish(),  // Ship To
  notes: z.string().max(5000).nullish(),
  terms: z.string().max(10000).nullish(),                  // Terms & Conditions
});

/** Set a draft invoice's header details. Due date is derived from the payment terms unless custom. */
export async function setInvoiceDetails(ctx: RecordCtx, id: string, input: z.infer<typeof detailsSchema>) {
  const { row } = await loadRow(ctx, 'invoice', id, 'update', true);
  if (row.status !== 'draft') throw badRequest('Only draft invoices can be edited. Raise a credit note or revise instead.');
  const pt = input.paymentTerms ?? null;
  // terms drive the due date; 'custom' (or none) keeps the hand-set due date
  const dueDate = pt && pt !== 'custom' ? dueFromTerms(pt, String(row.invoice_date).slice(0, 10)) : (input.dueDate ?? null);
  await ctx.tx.query(
    `update invoices set subject = $3, customer_ref = $4, customer_ref_date = $5, payment_terms = $6, due_date = $7,
            shipping_address = $8, notes = $9, terms = $10, updated_at = now()
      where tenant_id = $1 and id = $2`,
    [ctx.tenantId, id, input.subject ?? null, input.poNumber ?? null, input.poDate ?? null, pt, dueDate, input.shippingAddress ?? null, input.notes ?? null, input.terms ?? null],
  );
  return getInvoice(ctx, id);
}

/**
 * Draft invoice from an order: everything not yet invoiced, or one payment milestone (each order
 * line billed at the milestone's share, keeping HSN and GST rates).
 */
export async function invoiceFromOrder(ctx: RecordCtx, orderId: string, opts: { milestoneId?: string | null }) {
  const { row: o } = await loadRow(ctx, 'sales_order', orderId, 'read');
  if (['draft', 'cancelled'].includes(String(o.status))) throw badRequest('Confirm the order before invoicing it');
  const lines = await ctx.tx.query<{ id: string; product_id: string | null; name: string; description: string | null; hsn_sac: string | null; unit: string | null; quantity: string; unit_price: string; discount_pct: string; tax_rate: string; invoiced_qty: string; line_subtotal: string }>(
    `select * from sales_order_lines where tenant_id = $1 and order_id = $2 order by position`,
    [ctx.tenantId, orderId],
  );
  const settings = await billingSettings(ctx);
  let input: (LineInput & { orderLineId?: string | null })[];
  let milestone: { id: string; name: string; amount: string; invoice_id: string | null } | null = null;
  if (opts.milestoneId) {
    milestone = await ctx.tx.one(`select id, name, amount, invoice_id from order_milestones where tenant_id = $1 and order_id = $2 and id = $3`, [ctx.tenantId, orderId, opts.milestoneId]);
    if (!milestone) throw notFound('Milestone not found');
    if (milestone.invoice_id) {
      const inv = await ctx.tx.one<{ status: string }>(`select status from invoices where tenant_id = $1 and id = $2`, [ctx.tenantId, milestone.invoice_id]);
      if (inv && inv.status !== 'cancelled') throw conflict('This milestone already has an invoice', { invoiceId: milestone.invoice_id });
    }
    const share = Number(milestone.amount) / Number(o.grand_total);
    if (!(share > 0)) throw badRequest('The milestone has no amount');
    input = lines.map((l) => ({
      productId: l.product_id,
      orderLineId: l.id,
      name: `${milestone!.name}: ${l.name}`,
      description: `${Math.round(share * 10000) / 100}% of ${Number(l.quantity)} ${l.unit ?? 'Nos'} — order ${o.order_number}`,
      hsnSac: l.hsn_sac,
      unit: 'Lot',
      quantity: 1,
      unitPrice: r2(Number(l.line_subtotal) * share),
      discountPct: 0,
      taxRate: Number(l.tax_rate),
    }));
  } else {
    input = lines
      .map((l) => ({ l, q: Number(l.quantity) - Number(l.invoiced_qty) }))
      .filter((x) => x.q > 1e-9)
      .map(({ l, q }) => ({ productId: l.product_id, orderLineId: l.id, name: l.name, description: l.description, hsnSac: l.hsn_sac, unit: l.unit, quantity: q, unitPrice: Number(l.unit_price), discountPct: Number(l.discount_pct), taxRate: Number(l.tax_rate) }));
    if (!input.length) throw badRequest('Everything on this order is already invoiced');
  }
  const acc = o.account_id ? await ctx.tx.one<{ state: string | null }>(`select state from accounts where tenant_id = $1 and id = $2`, [ctx.tenantId, o.account_id]) : null;
  const billTo = (o.bill_to as Record<string, string> | null) ?? {};
  const r = await createRecord(ctx, 'invoice', {
    name: milestone ? `${o.name} — ${milestone.name}` : String(o.name),
    // a milestone bills a share of the taxable value; otherwise the order's prices as they were entered
    tax_inclusive: milestone ? false : !!o.tax_inclusive,
    account_id: o.account_id ?? null,
    contact_id: o.contact_id ?? null,
    place_of_supply: billTo.state || acc?.state || null,
    shipping_address: o.site_address ?? null,
    due_date: new Date(Date.now() + settings.dueDays * 86_400_000).toISOString().slice(0, 10),
    ...(o.terms ? { terms: o.terms } : {}),
  });
  // copied by the system (not through field permissions)
  await ctx.tx.query(`update invoices set sales_order_id = $3, milestone_id = $4, customer_ref = $5, customer_ref_date = $6 where tenant_id = $1 and id = $2`, [
    ctx.tenantId, r.record.id, orderId, milestone?.id ?? null, o.customer_ref ?? null, o.customer_ref_date ?? null,
  ]);
  const events = [...r.events, ...(await saveInvoiceLines(ctx, r.record.id, input))];
  if (milestone) await ctx.tx.query(`update order_milestones set invoice_id = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, milestone.id, r.record.id]);
  return { id: r.record.id, events };
}

interface TimeRow { id: string; task_id: string | null; user_id: string; work_date: string; minutes: number; notes: string | null; bill_rate: number; task_name: string | null; task_rate: number | null; person: string | null; member_rate: number | null }

/**
 * Draft invoice from a project's unbilled billable time. Each entry's rate is its own bill rate, else the
 * rate implied by the project's billing method (task / staff / project rate), else a rate passed in.
 * Entries are grouped into lines (by task, by person, or one line each), and marked invoiced so they are
 * never billed twice. With `preview`, nothing is written — it just returns the totals for a confirm step.
 */
export async function invoiceFromTime(
  ctx: RecordCtx,
  projectId: string,
  opts: { from?: string | null; to?: string | null; grouping?: 'task' | 'person' | 'detailed'; taxRate?: number; rate?: number | null; forexPct?: number | null; forexAmount?: number | null; paymentTerms?: string | null; preview?: boolean; automated?: boolean },
): Promise<{ preview: true; entries: number; lines: number; totalHours: number; amount: number; forex: number; taxRate: number; currency: string; export: boolean } | { id: string | null; events: RecordEvent[] }> {
  const p = await ctx.tx.one<{ name: string; account_id: string | null; billing_method: string; project_rate: string | null; currency: string; custom: Record<string, unknown> | null }>(
    `select name, account_id, billing_method, project_rate, currency, custom from projects where tenant_id = $1 and id = $2 and deleted_at is null`,
    [ctx.tenantId, projectId],
  );
  if (!p) throw notFound('Project not found');
  const currency = String(p.currency || 'INR');
  const isExport = currency !== 'INR';
  const from = opts.from || null;
  const to = opts.to || null;
  const rows = await ctx.tx.query<TimeRow>(
    `select e.id, e.task_id, e.user_id, e.work_date::text as work_date, e.minutes, e.notes, e.bill_rate::float8 as bill_rate,
            t.name as task_name, t.rate::float8 as task_rate, u.full_name as person, m.bill_rate::float8 as member_rate
       from time_entries e
       left join project_tasks t on t.tenant_id = e.tenant_id and t.id = e.task_id
       left join users u on u.tenant_id = e.tenant_id and u.id = e.user_id
       left join project_members m on m.tenant_id = e.tenant_id and m.project_id = e.project_id and m.user_id = e.user_id
      where e.tenant_id = $1 and e.project_id = $2 and e.billable = true and e.invoice_id is null and e.status <> 'rejected' and e.minutes > 0
        and ($3::date is null or e.work_date >= $3) and ($4::date is null or e.work_date <= $4)
      order by e.work_date, t.name nulls last`,
    [ctx.tenantId, projectId, from, to],
  );
  // an automated run with nothing to bill this period simply creates no invoice
  if (!rows.length) {
    if (opts.automated) return { id: null, events: [] };
    throw badRequest('No unbilled billable time in that range');
  }
  const projRate = Number(p.project_rate ?? 0);
  const override = opts.rate != null && opts.rate > 0 ? opts.rate : null;
  const rateFor = (r: TimeRow): number => {
    if (override != null) return override;
    if (r.bill_rate > 0) return r.bill_rate;
    if (p.billing_method === 'time_task_rate' && (r.task_rate ?? 0) > 0) return r.task_rate!;
    if (p.billing_method === 'time_staff_rate' && (r.member_rate ?? 0) > 0) return r.member_rate!;
    return projRate;
  };
  // Exports of services under LUT are zero-rated (no GST); domestic time defaults to 18% GST. A caller
  // can still pass an explicit rate (e.g. an export billed with payment of tax).
  const taxRate = opts.taxRate ?? (isExport ? 0 : 18);
  const grouping = opts.grouping ?? 'task';
  // one line per (group, rate) so a line never mixes rates
  const groups = new Map<string, { label: string; hours: number; rate: number; notes: Set<string>; ids: string[] }>();
  for (const r of rows) {
    const rate = rateFor(r);
    const label = grouping === 'person' ? r.person ?? 'Team' : grouping === 'detailed' ? `${r.work_date} · ${r.task_name ?? 'General'}` : r.task_name ?? 'General';
    const key = grouping === 'detailed' ? r.id : `${label}::${rate}`;
    const g = groups.get(key) ?? { label, hours: 0, rate, notes: new Set<string>(), ids: [] };
    g.hours = r2(g.hours + r.minutes / 60);
    g.ids.push(r.id);
    if (r.notes) g.notes.add(r.notes.trim());
    groups.set(key, g);
  }
  const input: (LineInput & { isService?: boolean })[] = [...groups.values()]
    .filter((g) => g.hours > 0)
    .map((g) => ({
      name: `${g.label} — time`,
      description: [grouping === 'detailed' ? null : `${g.hours} hours`, [...g.notes].slice(0, 12).join('; ') || null].filter(Boolean).join(' · ') || undefined,
      hsnSac: null,
      unit: 'Hours',
      quantity: g.hours,
      unitPrice: g.rate,
      discountPct: 0,
      taxRate,
      isService: true,
    }));
  const totalHours = r2(input.reduce((s, l) => s + l.quantity, 0));
  const amount = r2(input.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
  // Forex / bank charges passed to the client: a percentage of the billed time plus any flat amount, both
  // in the invoice currency. The percentage is remembered on the project so later invoices carry it.
  const customForex = Number((p.custom as { forexPct?: unknown } | null)?.forexPct ?? 0);
  const forexPct = opts.forexPct != null ? opts.forexPct : customForex;
  const forexFlat = opts.forexAmount != null && opts.forexAmount > 0 ? opts.forexAmount : 0;
  const forex = r2((amount * (forexPct > 0 ? forexPct : 0)) / 100 + forexFlat);
  if (opts.preview) return { preview: true as const, entries: rows.length, lines: input.length + (forex > 0 ? 1 : 0), totalHours, amount, forex, taxRate, currency, export: isExport };
  if (forex > 0)
    input.push({
      name: 'Forex & bank charges',
      description: [forexPct > 0 ? `${forexPct}% of billed time` : null, forexFlat > 0 ? `flat ${forexFlat}` : null].filter(Boolean).join(' + ') || undefined,
      hsnSac: null,
      unit: null,
      quantity: 1,
      unitPrice: forex,
      discountPct: 0,
      taxRate,
      isService: true,
    });

  const acc = p.account_id ? await ctx.tx.one<{ state: string | null }>(`select state from accounts where tenant_id = $1 and id = $2`, [ctx.tenantId, p.account_id]) : null;
  const settings = await billingSettings(ctx);
  const span = from || to ? ` (${from ?? '…'} – ${to ?? '…'})` : '';
  // a clean, professional subject — "Professional services — November 2026" (or a month range) — instead of
  // a concatenation of the time-entry names; the user can refine or AI-generate it on the invoice.
  const days = rows.map((x) => x.work_date).filter(Boolean).sort();
  const monthOf = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  const period = days.length ? (monthOf(days[0]!) === monthOf(days[days.length - 1]!) ? monthOf(days[0]!) : `${monthOf(days[0]!)} – ${monthOf(days[days.length - 1]!)}`) : '';
  const subject = `Professional services${period ? ` — ${period}` : ''}`;
  // payment terms (e.g. net_7) drive the due date here and again at issue; fall back to the global due days
  const terms = opts.paymentTerms !== undefined ? opts.paymentTerms : ((p.custom as { paymentTerms?: string } | null)?.paymentTerms ?? null);
  const invDate = new Date(Date.now() + 5.5 * 3_600_000).toISOString().slice(0, 10);
  const dueDate = (terms ? dueFromTerms(terms, invDate) : null) ?? new Date(Date.now() + settings.dueDays * 86_400_000).toISOString().slice(0, 10);
  const r = await createRecord(ctx, 'invoice', {
    name: `${p.name} — time${span}`,
    subject,
    tax_inclusive: false,
    account_id: p.account_id ?? null,
    currency,
    // an export's place of supply (96 = Other Country) is derived from the currency at tax time
    place_of_supply: isExport ? null : (acc?.state ?? null),
    ...(terms ? { payment_terms: terms } : {}),
    due_date: dueDate,
  });
  await ctx.tx.query(`update invoices set project_id = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, r.record.id, projectId]);
  // remember an explicitly-set forex rate / payment terms so the project's later invoices default to them
  if (opts.forexPct != null) await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{forexPct}', to_jsonb($3::numeric)) where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, opts.forexPct]);
  if (opts.paymentTerms != null) await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{paymentTerms}', to_jsonb($3::text)) where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, opts.paymentTerms]);
  const events = [...r.events, ...(await saveInvoiceLines(ctx, r.record.id, input))];
  const ids = [...groups.values()].flatMap((g) => g.ids);
  await ctx.tx.query(`update time_entries set status = 'invoiced', invoice_id = $3, updated_at = now() where tenant_id = $1 and id = any($2::uuid[])`, [ctx.tenantId, ids, r.record.id]);
  return { id: r.record.id, events };
}

/** Assigns the GST number, snapshots the parties and locks the document. */
/**
 * Issues a draft. `imported`: an invoice raised and reported elsewhere (Zoho, Tally…) keeps its own number
 * and is marked imported, so SanchalanOS never reports it to GSTR-1 or e-invoicing again.
 */
/** Assign a draft invoice to a legal entity (null = primary). Only before issue, since it drives the series + posting. */
export async function setInvoiceEntity(ctx: RecordCtx, id: string, entityId: string | null): Promise<void> {
  const row = await ctx.tx.one<{ status: string }>(`select status from invoices where tenant_id = $1 and id = $2 and deleted_at is null`, [ctx.tenantId, id]);
  if (!row) throw notFound('Invoice not found');
  if (row.status !== 'draft') throw badRequest('The entity can only be changed while the invoice is a draft');
  if (entityId && !(await ctx.tx.one(`select 1 from entities where tenant_id = $1 and id = $2`, [ctx.tenantId, entityId]))) throw badRequest('That entity does not exist');
  await ctx.tx.query(`update invoices set entity_id = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, entityId]);
}

export async function issueInvoice(ctx: RecordCtx, id: string, imported: { number: string; source?: string | null } | null = null): Promise<RecordEvent[]> {
  const { row } = await loadRow(ctx, 'invoice', id, 'update', true);
  if (row.status !== 'draft') throw badRequest('This invoice was already issued');
  const lines = await invoiceLines(ctx, id);
  if (!lines.length) throw badRequest('Add at least one line');
  if (!row.account_id) throw badRequest('Choose the customer');
  if (row.approval_status === 'not_required' || row.approval_status === 'required') row.approval_status = await reevaluate(ctx, 'invoice', id);
  assertApproved(row, row.doc_type === 'credit_note' ? 'credit note' : 'invoice');
  const acc = await ctx.tx.one<{ name: string; gstin: string | null; address: string | null; city: string | null; state: string | null; pincode: string | null }>(
    `select name, gstin, address, city, state, pincode from accounts where tenant_id = $1 and id = $2`,
    [ctx.tenantId, row.account_id],
  );
  if (!acc) throw badRequest('The customer no longer exists');
  if (acc.gstin && !validGstin(acc.gstin)) throw badRequest(`The customer's GSTIN ${acc.gstin} is not valid (check digit). Fix it on the account first.`);
  await recompute(ctx, id, row);
  if (row.doc_type === 'credit_note') {
    if (!row.original_invoice_id) throw badRequest('A credit note must refer to an invoice');
    await assertCreditFits(ctx, id, String(row.original_invoice_id));
  }
  const tc = await taxContext(ctx, row);
  if (tc.company.gstin && !validGstin(tc.company.gstin)) throw badRequest('Your company GSTIN in Sales setup is not valid');
  const settings = await billingSettings(ctx);
  const date = row.invoice_date instanceof Date ? (row.invoice_date as Date).toISOString().slice(0, 10) : String(row.invoice_date).slice(0, 10);
  const series = row.doc_type === 'credit_note' ? 'credit_note' : row.doc_type === 'proforma' ? 'proforma' : 'invoice';
  let prefix = series === 'credit_note' ? settings.creditNotePrefix : series === 'proforma' ? 'PI' : settings.invoicePrefix;
  // a non-primary legal entity bills under its own prefix + its own counter (its own GST series)
  let entityKey: string | null = null;
  if (row.entity_id) {
    const ent = await ctx.tx.one<{ is_primary: boolean; invoice_prefix: string | null }>(`select is_primary, invoice_prefix from entities where tenant_id = $1 and id = $2`, [ctx.tenantId, row.entity_id]);
    if (ent && !ent.is_primary) {
      if (!ent.invoice_prefix) throw badRequest('Set an invoice prefix for this entity (Books → Entities → edit) before issuing its invoices — each entity needs its own number series.');
      prefix = ent.invoice_prefix;
      entityKey = String(row.entity_id);
    }
  }
  // a tax invoice raised against a project carries that project's code as a segment of its number
  // (e.g. INV/26-27/SMF/0005). The counter stays one continuous series. Existing invoices keep theirs.
  let segment: string | null = null;
  if (series === 'invoice' && row.project_id) {
    const proj = await ctx.tx.one<{ name: string; project_code: string | null }>(`select name, project_code from projects where tenant_id = $1 and id = $2`, [ctx.tenantId, row.project_id]);
    let code = proj?.project_code?.trim() || null;
    if (!code && proj) {
      code = await generateProjectCode(ctx.tx, ctx.tenantId, proj.name);
      await ctx.tx.query(`update projects set project_code = $3 where tenant_id = $1 and id = $2 and (project_code is null or project_code = '')`, [ctx.tenantId, row.project_id, code]);
    }
    segment = code;
  }
  // a revised invoice (reverted to draft, then re-issued) keeps its original number and financial year
  const reissue = !imported && !!row.invoice_number && !!row.financial_year;
  const n = imported
    ? { number: imported.number.trim().slice(0, 60), fy: financialYear(date) }
    : reissue
      ? { number: String(row.invoice_number), fy: String(row.financial_year) }
      : await nextFyNumber(ctx, series, date, prefix, entityKey, segment);
  if (imported && (await ctx.tx.one(`select 1 from invoices where tenant_id = $1 and doc_type = $2 and invoice_number = $3 and id <> $4`, [ctx.tenantId, row.doc_type, n.number, id])))
    throw badRequest(`Invoice ${n.number} is already in SanchalanOS`);
  // terms (other than custom) date the invoice from the day it is issued
  const due = dueFromTerms(row.payment_terms as string | null, date) ?? row.due_date ?? new Date(new Date(`${date}T00:00:00Z`).getTime() + settings.dueDays * 86_400_000).toISOString().slice(0, 10);
  // a foreign-currency invoice is booked at the day's reference rate unless one was set
  if (row.currency && row.currency !== 'INR' && Number(row.exchange_rate ?? 1) === 1) {
    const fx = await rateForDoc(ctx.tx, ctx.tenantId, String(row.currency), date);
    if (!fx) throw badRequest(`Set the ${row.currency} exchange rate on the invoice (the day's rate could not be fetched)`);
    await ctx.tx.query(`update invoices set exchange_rate = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, fx.rate]);
  }
  await ctx.tx.query(
    `update invoices set status = 'issued', invoice_number = $3, financial_year = $4, issued_at = now(), due_date = $5,
            buyer_name = $6, buyer_gstin = $7, buyer_address = $8, buyer_state = $9, buyer_pincode = $10,
            seller_gstin = $11, seller_state = $12, place_of_supply = coalesce(place_of_supply, $13), imported = $14, import_source = $15
      where tenant_id = $1 and id = $2`,
    [
      ctx.tenantId, id, n.number, n.fy, due,
      acc.name, acc.gstin, [acc.address, acc.city].filter(Boolean).join(', ') || null, acc.state, acc.pincode,
      tc.company.gstin || null, tc.company.state || null, stateName(tc.pos), !!imported, imported?.source?.slice(0, 200) ?? null,
    ],
  );
  // order lines are now (partly) invoiced; a milestone invoice covers its share of each line
  for (const l of lines) if (l.orderLineId) await ctx.tx.query(invoicedSql(!!row.milestone_id, 1), [ctx.tenantId, l.orderLineId, row.milestone_id ? l.lineSubtotal : l.quantity]);
  const events: RecordEvent[] = [{ objectKey: 'invoice', recordId: id, kind: 'updated', changes: { status: ['draft', 'issued'] } }];
  if (row.doc_type === 'credit_note' && row.original_invoice_id) events.push(...(await applyCredit(ctx, String(row.original_invoice_id))));
  await ctx.tx.query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'invoice',$3)`, [ctx.tenantId, imported ? `Imported as ${n.number}${imported.source ? ` from ${imported.source}` : ''}` : `Issued as ${n.number}`, id]);
  await repost(ctx.tx, ctx.tenantId, 'invoice', id);
  if (row.sales_order_id) await ctx.tx.query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'sales_order',$3)`, [ctx.tenantId, `${series === 'credit_note' ? 'Credit note' : 'Invoice'} ${n.number} issued`, row.sales_order_id]);
  // the signature an admin chose to put on every invoice (not on imports, nor a second time on a re-issue)
  if (settings.autoSignId && !imported && !reissue) {
    const { signDocument } = await import('./organisation');
    await ctx.tx.query('savepoint auto_sign');
    try {
      await signDocument(ctx, 'invoice', id, settings.autoSignId, { system: true });
      await ctx.tx.query('release savepoint auto_sign');
    } catch {
      await ctx.tx.query('rollback to savepoint auto_sign');
    }
  }
  return events;
}

/** invoiced_qty moves by a quantity, or (milestone invoices) by the value share of the line. */
function invoicedSql(byValue: boolean, sign: 1 | -1) {
  const delta = byValue ? `round(quantity * $3 / nullif(line_subtotal, 0), 3)` : `$3`;
  return `update sales_order_lines set invoiced_qty = least(quantity, greatest(invoiced_qty ${sign > 0 ? '+' : '-'} ${delta}, 0)) where tenant_id = $1 and id = $2`;
}

const creditKey = (l: { productId: string | null; name: string; unitPrice: number }) => `${l.productId ?? ''}|${l.name.trim().toLowerCase()}|${Number(l.unitPrice).toFixed(2)}`;

/** Quantities of an invoice's lines already credited by issued credit notes (optionally excluding one). */
async function creditedQuantities(ctx: RecordCtx, invoiceId: string, exceptId?: string): Promise<Map<string, number>> {
  const rows = await ctx.tx.query<{ product_id: string | null; name: string; unit_price: string; quantity: string }>(
    `select l.product_id, l.name, l.unit_price, l.quantity from invoice_lines l join invoices c on c.tenant_id = l.tenant_id and c.id = l.order_id
      where c.tenant_id = $1 and c.original_invoice_id = $2 and c.doc_type = 'credit_note' and c.status not in ('draft', 'cancelled') and c.deleted_at is null and c.id <> coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')`,
    [ctx.tenantId, invoiceId, exceptId ?? null],
  );
  const m = new Map<string, number>();
  for (const r of rows) {
    const k = creditKey({ productId: r.product_id, name: r.name, unitPrice: Number(r.unit_price) });
    m.set(k, (m.get(k) ?? 0) + Number(r.quantity));
  }
  return m;
}

/** A credit note may never credit more than the original invoice — per line and in value. */
async function assertCreditFits(ctx: RecordCtx, creditNoteId: string, originalId: string) {
  const orig = await ctx.tx.one<{ grand_total: string; status: string; doc_type: string }>(`select grand_total, status, doc_type from invoices where tenant_id = $1 and id = $2 and deleted_at is null for update`, [ctx.tenantId, originalId]);
  if (!orig || orig.doc_type !== 'tax_invoice' || !['issued', 'partially_paid', 'paid'].includes(orig.status)) throw badRequest('The original invoice is not an issued tax invoice');
  const cn = await ctx.tx.one<{ grand_total: string }>(`select grand_total from invoices where tenant_id = $1 and id = $2`, [ctx.tenantId, creditNoteId]);
  const other = await ctx.tx.one<{ v: string }>(
    `select coalesce(sum(grand_total), 0) as v from invoices where tenant_id = $1 and original_invoice_id = $2 and doc_type = 'credit_note' and status not in ('draft', 'cancelled') and deleted_at is null and id <> $3`,
    [ctx.tenantId, originalId, creditNoteId],
  );
  const room = Math.round((Number(orig.grand_total) - Number(other?.v ?? 0)) * 100) / 100;
  if (Number(cn?.grand_total ?? 0) > room + 0.01) throw badRequest(`Credit notes cannot exceed the invoice: only ${room.toFixed(2)} is left to credit`);
  const origLines = await invoiceLines(ctx, originalId);
  const done = await creditedQuantities(ctx, originalId, creditNoteId);
  const want = new Map<string, number>();
  for (const l of await invoiceLines(ctx, creditNoteId)) want.set(creditKey(l), (want.get(creditKey(l)) ?? 0) + Number(l.quantity));
  for (const [k, q] of want) {
    const total = origLines.filter((l) => creditKey(l) === k).reduce((n, l) => n + Number(l.quantity), 0);
    if (!total) throw badRequest('A credit note line does not match any line of the original invoice');
    if (q + (done.get(k) ?? 0) > total + 1e-9) throw badRequest(`${k.split('|')[1]}: only ${Math.max(0, total - (done.get(k) ?? 0))} left to credit`);
  }
}

/** Credit notes reduce what the original invoice still owes. */
async function applyCredit(ctx: RecordCtx, invoiceId: string): Promise<RecordEvent[]> {
  await ctx.tx.query(
    `update invoices i set amount_credited = least(i.grand_total, coalesce((select sum(c.grand_total) from invoices c where c.tenant_id = i.tenant_id and c.original_invoice_id = i.id and c.doc_type = 'credit_note' and c.status <> 'draft' and c.status <> 'cancelled' and c.deleted_at is null), 0))
      where i.tenant_id = $1 and i.id = $2`,
    [ctx.tenantId, invoiceId],
  );
  return refreshInvoicePaid(ctx, invoiceId);
}

/** amount_paid from allocations of received payments; status follows the balance. */
export async function refreshInvoicePaid(ctx: RecordCtx, invoiceId: string): Promise<RecordEvent[]> {
  const before = await ctx.tx.one<{ status: string; amount_paid: string; sales_order_id: string | null }>(`select status, amount_paid, sales_order_id from invoices where tenant_id = $1 and id = $2`, [ctx.tenantId, invoiceId]);
  if (!before || before.status === 'draft' || before.status === 'cancelled') return [];
  const r = await ctx.tx.one<{ status: string; amount_paid: string }>(
    `update invoices i set amount_paid = x.paid,
            status = case when x.paid + i.amount_credited + i.amount_written_off >= i.grand_total - 0.009 then 'paid' when x.paid > 0 or i.amount_credited > 0 or i.amount_written_off > 0 then 'partially_paid' else 'issued' end
       from (select coalesce(sum(a.amount), 0) as paid from payment_allocations a join payments p on p.tenant_id = a.tenant_id and p.id = a.payment_id
              where a.tenant_id = $1 and a.invoice_id = $2 and p.status = 'received') x
      where i.tenant_id = $1 and i.id = $2 and i.doc_type <> 'credit_note' returning i.status, i.amount_paid`,
    [ctx.tenantId, invoiceId],
  );
  const events: RecordEvent[] = [];
  if (r && r.status !== before.status) events.push({ objectKey: 'invoice', recordId: invoiceId, kind: 'updated', changes: { status: [before.status, r.status] } });
  // a milestone invoice keeps its milestone in step
  await ctx.tx.query(
    `update order_milestones m set amount_paid = least(m.amount, i.amount_paid + i.amount_credited),
            status = case when i.amount_paid + i.amount_credited >= m.amount - 0.009 then 'paid' when m.status = 'paid' then 'due' else m.status end,
            paid_at = case when i.amount_paid + i.amount_credited >= m.amount - 0.009 then coalesce(m.paid_at, now()) else null end
       from invoices i where i.tenant_id = $1 and i.id = $2 and m.tenant_id = $1 and m.id = i.milestone_id`,
    [ctx.tenantId, invoiceId],
  );
  if (before.sales_order_id) events.push(...(await refreshOrderPaid(ctx, before.sales_order_id)));
  return events;
}

/**
 * With billing on, an order's paid amount comes from money actually received: allocations to its
 * invoices plus the unapplied part of payments taken against the order (advances).
 */
export async function refreshOrderPaid(ctx: RecordCtx, orderId: string): Promise<RecordEvent[]> {
  const before = await ctx.tx.one<{ payment_status: string; amount_paid: string }>(`select payment_status, amount_paid from sales_orders where tenant_id = $1 and id = $2`, [ctx.tenantId, orderId]);
  if (!before) return [];
  const r = await ctx.tx.one<{ payment_status: string; amount_paid: string }>(
    `update sales_orders o set amount_paid = x.paid,
            payment_status = case when x.paid <= 0 then 'unpaid' when x.paid >= o.grand_total - 0.01 then 'paid' else 'partially_paid' end
       from (select
               coalesce((select sum(a.amount) from payment_allocations a join payments p on p.tenant_id = a.tenant_id and p.id = a.payment_id
                          join invoices i on i.tenant_id = a.tenant_id and i.id = a.invoice_id
                         where a.tenant_id = $1 and i.sales_order_id = $2 and p.status = 'received' and i.status <> 'cancelled'), 0)
             + coalesce((select sum(p.unallocated) from payments p where p.tenant_id = $1 and p.sales_order_id = $2 and p.status = 'received' and p.deleted_at is null), 0) as paid) x
      where o.tenant_id = $1 and o.id = $2 returning o.payment_status, o.amount_paid`,
    [ctx.tenantId, orderId],
  );
  if (!r || (r.payment_status === before.payment_status && Number(r.amount_paid) === Number(before.amount_paid))) return [];
  return [{ objectKey: 'sales_order', recordId: orderId, kind: 'updated', changes: { amount_paid: [Number(before.amount_paid), Number(r.amount_paid)], payment_status: [before.payment_status, r.payment_status] } }];
}

export async function cancelInvoice(ctx: RecordCtx, id: string, reason: string): Promise<RecordEvent[]> {
  const { row } = await loadRow(ctx, 'invoice', id, 'update', true);
  if (row.status === 'draft') throw badRequest('Delete the draft instead');
  if (row.status === 'cancelled') throw badRequest('Already cancelled');
  const paid = await ctx.tx.one<{ n: string }>(`select count(*) n from payment_allocations a join payments p on p.tenant_id = a.tenant_id and p.id = a.payment_id where a.tenant_id = $1 and a.invoice_id = $2 and p.status = 'received'`, [ctx.tenantId, id]);
  if (Number(paid?.n)) throw badRequest('Payments are applied to this invoice; remove them first or raise a credit note');
  const cn = await ctx.tx.one<{ n: string }>(`select count(*) n from invoices where tenant_id = $1 and original_invoice_id = $2 and status <> 'cancelled' and status <> 'draft' and deleted_at is null`, [ctx.tenantId, id]);
  if (Number(cn?.n)) throw badRequest('Credit notes exist against this invoice');
  await ctx.tx.query(`update invoices set status = 'cancelled', cancelled_at = now(), cancel_reason = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, reason]);
  for (const l of await invoiceLines(ctx, id)) if (l.orderLineId) await ctx.tx.query(invoicedSql(!!row.milestone_id, -1), [ctx.tenantId, l.orderLineId, row.milestone_id ? l.lineSubtotal : l.quantity]);
  if (row.milestone_id) await ctx.tx.query(`update order_milestones set invoice_id = null where tenant_id = $1 and id = $2 and invoice_id = $3`, [ctx.tenantId, row.milestone_id, id]);
  const events: RecordEvent[] = [{ objectKey: 'invoice', recordId: id, kind: 'updated', changes: { status: [row.status, 'cancelled'] } }];
  if (row.doc_type === 'credit_note' && row.original_invoice_id) events.push(...(await applyCredit(ctx, String(row.original_invoice_id))));
  if (row.sales_order_id) events.push(...(await refreshOrderPaid(ctx, String(row.sales_order_id))));
  await repost(ctx.tx, ctx.tenantId, 'invoice', id);
  await repost(ctx.tx, ctx.tenantId, 'write_off', id);
  await releaseInvoice(ctx.tx, ctx.tenantId, id);
  return events;
}

/**
 * Reverts an issued invoice to a draft so it can be corrected (e.g. change a forex charge) and re-issued
 * under the same number. Only when it is safe to do so — not paid, no credit notes, no live e-invoice —
 * otherwise GST law needs a credit note. Reverting un-posts the ledger entry (a draft is never posted);
 * re-issuing keeps the original number, date and financial year.
 */
export async function reviseInvoice(ctx: RecordCtx, id: string): Promise<RecordEvent[]> {
  const { row } = await loadRow(ctx, 'invoice', id, 'update', true);
  if (row.doc_type !== 'tax_invoice') throw badRequest('Only tax invoices can be revised');
  if (row.status === 'draft') throw badRequest('This invoice is already a draft — edit it directly');
  if (row.status !== 'issued') throw badRequest('Only an issued, unpaid invoice can be revised. Remove the payment, or raise a credit note instead.');
  if (row.irn && !row.irn_cancelled_at) throw badRequest('This invoice has an e-invoice (IRN). Cancel the IRN on the GST portal first, then revise it.');
  const paid = await ctx.tx.one<{ n: string }>(`select count(*) n from payment_allocations a join payments p on p.tenant_id = a.tenant_id and p.id = a.payment_id where a.tenant_id = $1 and a.invoice_id = $2 and p.status = 'received'`, [ctx.tenantId, id]);
  if (Number(paid?.n)) throw badRequest('Payments are applied to this invoice; remove them first or raise a credit note');
  const cn = await ctx.tx.one<{ n: string }>(`select count(*) n from invoices where tenant_id = $1 and original_invoice_id = $2 and status <> 'cancelled' and status <> 'draft' and deleted_at is null`, [ctx.tenantId, id]);
  if (Number(cn?.n)) throw badRequest('Credit notes exist against this invoice; raise an adjustment instead');
  // back to draft; keep the number, date and financial year so re-issuing reproduces the same invoice,
  // corrected. Only 'status' is changed here — the DB guard on issued invoices allows that column, and
  // once the row is a draft the lines become editable again. (Re-issuing resets issued_at.)
  await ctx.tx.query(`update invoices set status = 'draft' where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  for (const l of await invoiceLines(ctx, id)) if (l.orderLineId) await ctx.tx.query(invoicedSql(!!row.milestone_id, -1), [ctx.tenantId, l.orderLineId, row.milestone_id ? l.lineSubtotal : l.quantity]);
  await repost(ctx.tx, ctx.tenantId, 'invoice', id); // un-posts the ledger entry
  await ctx.tx.query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'invoice',$3)`, [ctx.tenantId, `Reopened for revision (was issued as ${row.invoice_number})`, id]);
  return [{ objectKey: 'invoice', recordId: id, kind: 'updated', changes: { status: ['issued', 'draft'] } }];
}

/** Draft credit note against an issued invoice (all lines, or chosen quantities). */
export async function creditNoteFrom(ctx: RecordCtx, invoiceId: string, opts: { lines?: { lineId: string; quantity: number }[] | null; reason: string }) {
  const { row } = await loadRow(ctx, 'invoice', invoiceId, 'read');
  if (row.doc_type !== 'tax_invoice' || !['issued', 'partially_paid', 'paid'].includes(String(row.status))) throw badRequest('Credit notes can only be raised against issued tax invoices');
  const lines = await invoiceLines(ctx, invoiceId);
  // what earlier credit notes already took back
  const done = await creditedQuantities(ctx, invoiceId);
  const left = new Map(lines.map((l) => [l.id, 0]));
  {
    const pool = new Map(done);
    for (const l of lines) {
      const k = creditKey(l);
      const used = Math.min(Number(l.quantity), pool.get(k) ?? 0);
      pool.set(k, (pool.get(k) ?? 0) - used);
      left.set(l.id, Math.round((Number(l.quantity) - used) * 1000) / 1000);
    }
  }
  const pick = opts.lines?.length ? opts.lines : lines.filter((l) => (left.get(l.id) ?? 0) > 0).map((l) => ({ lineId: l.id, quantity: left.get(l.id)! }));
  if (!pick.length) throw badRequest('This invoice is already fully credited');
  const input: LineInput[] = [];
  for (const p of pick) {
    const l = lines.find((x) => x.id === p.lineId);
    if (!l) throw badRequest('A line does not belong to this invoice');
    const max = left.get(l.id) ?? 0;
    if (!(p.quantity > 0) || p.quantity > max + 1e-9) throw badRequest(max > 0 ? `${l.name}: credit between 0 and ${max}` : `${l.name} is already fully credited`);
    input.push({ productId: l.productId, name: l.name, description: l.description, hsnSac: l.hsnSac, unit: l.unit, quantity: p.quantity, unitPrice: l.unitPrice, discountPct: l.discountPct, taxRate: l.taxRate });
  }
  const r = await createRecord(ctx, 'invoice', {
    name: `Credit note — ${row.invoice_number}`,
    account_id: row.account_id ?? null,
    contact_id: row.contact_id ?? null,
    place_of_supply: row.place_of_supply ?? null,
    notes: opts.reason,
  });
  await ctx.tx.query(`update invoices set doc_type = 'credit_note', original_invoice_id = $3, sales_order_id = $4, due_date = null, project_id = $5 where tenant_id = $1 and id = $2`, [ctx.tenantId, r.record.id, invoiceId, row.sales_order_id ?? null, row.project_id ?? null]);
  const events = [...r.events, ...(await saveInvoiceLines(ctx, r.record.id, input))];
  if (row.project_id) await ctx.tx.query(`update invoice_lines set project_id = $3 where tenant_id = $1 and order_id = $2`, [ctx.tenantId, r.record.id, row.project_id]);
  return { id: r.record.id, events };
}

// ---------------------------------------------------------------------------------- payments
export interface PaymentInput {
  accountId?: string | null;
  salesOrderId?: string | null;
  milestoneId?: string | null;
  amount: number;
  date?: string | null;
  mode?: string | null;
  reference?: string | null;
  notes?: string | null;
  /** explicit allocations, or 'auto' (oldest due first) */
  allocations?: { invoiceId: string; amount: number }[] | 'auto' | null;
  /** books: bank / cash account the money landed in, TDS the customer deducted, bank charges */
  depositAccountId?: string | null;
  tdsAmount?: number;
  bankCharges?: number;
  /** deductions government buyers make: GST TDS (section 51), liquidated damages / penalty, retention money */
  gstTdsAmount?: number;
  ldAmount?: number;
  retentionAmount?: number;
  currency?: string;
  exchangeRate?: number;
}

export async function recordPayment(ctx: RecordCtx, input: PaymentInput) {
  let accountId = input.accountId ?? null;
  if (!accountId && input.salesOrderId) {
    const o = await readRowSystem(ctx, 'sales_order', input.salesOrderId);
    if (!o) throw notFound('Order not found');
    accountId = (o.account_id as string | null) ?? null;
  }
  if (!accountId) throw badRequest('The order has no customer; choose the customer for this payment');
  const deductions = r2((input.tdsAmount ?? 0) + (input.bankCharges ?? 0) + (input.gstTdsAmount ?? 0) + (input.ldAmount ?? 0) + (input.retentionAmount ?? 0));
  const booksFields = !!input.depositAccountId || deductions > 0 || (!!input.currency && input.currency !== 'INR');
  if (booksFields) {
    if (!hasAdmin(ctx.principal.permissions, 'books') && !hasAdmin(ctx.principal.permissions, 'billing')) throw forbidden('Deductions, deposit account and currency need the billing or books permission');
    if (deductions > input.amount) throw badRequest('The deductions cannot exceed the amount settled');
    if (input.currency && input.currency !== 'INR' && ((input.gstTdsAmount ?? 0) > 0 || (input.ldAmount ?? 0) > 0 || (input.retentionAmount ?? 0) > 0))
      throw badRequest('GST TDS, liquidated damages and retention are recorded on rupee receipts only');
    if (input.depositAccountId) {
      const a = await ctx.tx.one<{ subtype: string }>(`select subtype from gl_accounts where tenant_id = $1 and id = $2 and is_active`, [ctx.tenantId, input.depositAccountId]);
      if (!a || !['bank', 'cash'].includes(a.subtype)) throw badRequest('Deposit to a bank or cash account');
    }
    if (input.currency && input.currency !== 'INR' && !input.allocations && !hasAdmin(ctx.principal.permissions, 'books')) throw badRequest('Apply a foreign-currency receipt to its invoices');
  }
  const r = await createRecord(ctx, 'payment', {
    name: input.reference ? `Payment ${input.reference}` : 'Payment',
    account_id: accountId,
    sales_order_id: input.salesOrderId ?? null,
    amount: input.amount,
    payment_date: input.date ?? new Date().toISOString().slice(0, 10),
    mode: input.mode ?? 'bank_transfer',
    reference: input.reference ?? null,
    notes: input.notes ?? null,
  }, { viaService: true });
  const id = r.record.id;
  const events: RecordEvent[] = [...r.events];
  if (input.milestoneId) await ctx.tx.query(`update payments set milestone_id = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, input.milestoneId]);
  await ctx.tx.query(`update payments set name = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, `${r.record.payment_number}${input.reference ? ` · ${input.reference}` : ''}`]);
  if (booksFields) {
    await ctx.tx.query(
      `update payments set deposit_account_id = $3, tds_amount = $4, bank_charges = $5, currency = $6, exchange_rate = $7, gst_tds_amount = $8, ld_amount = $9, retention_amount = $10 where tenant_id = $1 and id = $2`,
      [
        ctx.tenantId, id, input.depositAccountId ?? null, input.tdsAmount ?? 0, input.bankCharges ?? 0, input.currency ?? 'INR', input.exchangeRate ?? 1,
        input.gstTdsAmount ?? 0, input.ldAmount ?? 0, input.retentionAmount ?? 0,
      ],
    );
  }
  if (input.allocations) events.push(...(await allocatePayment(ctx, id, input.allocations)));
  if ((input.retentionAmount ?? 0) > 0)
    await retentionFromReceipt(ctx, { id, number: String(r.record.payment_number), accountId, amount: input.retentionAmount!, date: String(r.record.payment_date ?? input.date ?? new Date().toISOString().slice(0, 10)).slice(0, 10), salesOrderId: input.salesOrderId ?? null, reference: input.reference ?? null });
  if (input.salesOrderId) events.push(...(await refreshOrderPaid(ctx, input.salesOrderId)));
  await repost(ctx.tx, ctx.tenantId, 'payment', id);
  return { id, number: r.record.payment_number as string, events };
}

export async function allocatePayment(ctx: RecordCtx, paymentId: string, allocations: { invoiceId: string; amount: number }[] | 'auto'): Promise<RecordEvent[]> {
  const { row: p } = await loadRow(ctx, 'payment', paymentId, 'update', true);
  if (p.status !== 'received') throw badRequest('This payment is void');
  let left = r2(Number(p.amount) - Number(p.amount_allocated));
  let plan: { invoiceId: string; amount: number }[];
  if (allocations === 'auto') {
    const open = await ctx.tx.query<{ id: string; balance_due: string }>(
      `select id, balance_due from invoices where tenant_id = $1 and account_id = $2 and doc_type = 'tax_invoice' and status in ('issued', 'partially_paid') and deleted_at is null
         and ($3::uuid is null or sales_order_id = $3::uuid) and currency = $4 and invoice_date <= $5::date order by due_date nulls last, invoice_date, invoice_number`,
      [ctx.tenantId, p.account_id, p.sales_order_id ?? null, p.currency ?? 'INR', p.payment_date],
    );
    plan = [];
    for (const inv of open) {
      if (left <= 0) break;
      const a = r2(Math.min(left, Number(inv.balance_due)));
      if (a > 0) {
        plan.push({ invoiceId: inv.id, amount: a });
        left = r2(left - a);
      }
    }
    left = r2(Number(p.amount) - Number(p.amount_allocated));
  } else {
    // one entry per invoice: duplicates are added up before any check
    const merged = new Map<string, number>();
    for (const a of allocations) {
      if (!(a.amount > 0)) throw badRequest('Allocation amounts must be positive');
      merged.set(a.invoiceId, r2((merged.get(a.invoiceId) ?? 0) + a.amount));
    }
    plan = [...merged].map(([invoiceId, amount]) => ({ invoiceId, amount }));
  }
  const total = r2(plan.reduce((s, a) => s + a.amount, 0));
  if (total > left + 0.009) throw badRequest(`Only ${left} of this payment is left to apply`);
  const touched = new Set<string>();
  for (const a of plan) {
    if (!(a.amount > 0)) continue;
    const inv = await ctx.tx.one<{ account_id: string | null; status: string; balance_due: string; doc_type: string; currency: string; exchange_rate: string; predates: boolean }>(
      `select account_id, status, balance_due, doc_type, currency, exchange_rate, (invoice_date > $3::date) as predates from invoices where tenant_id = $1 and id = $2 and deleted_at is null for update`,
      [ctx.tenantId, a.invoiceId, p.payment_date],
    );
    if (!inv || inv.doc_type !== 'tax_invoice') throw badRequest('Invoice not found');
    assertSameCurrency(p, inv, 'invoice');
    if (inv.account_id !== p.account_id) throw badRequest('The invoice belongs to another customer');
    if (!['issued', 'partially_paid'].includes(inv.status)) throw badRequest('Only open invoices take payments');
    // a receipt cannot settle an invoice raised after the money came in
    if (inv.predates) throw badRequest('This receipt is dated before the invoice was raised, so it cannot be applied to it. Check the date on the receipt or the invoice.');
    if (a.amount > Number(inv.balance_due) + 0.009) throw badRequest(`That is more than the invoice balance (${Number(inv.balance_due)})`);
    await ctx.tx.query(
      `insert into payment_allocations (tenant_id, payment_id, invoice_id, amount) values ($1,$2,$3,$4)
       on conflict (tenant_id, payment_id, invoice_id) do update set amount = payment_allocations.amount + excluded.amount`,
      [ctx.tenantId, paymentId, a.invoiceId, a.amount],
    );
    // belt and braces: received allocations never exceed what the invoice can take
    const cap = await ctx.tx.one<{ over: boolean }>(
      `select coalesce((select sum(x.amount) from payment_allocations x join payments p on p.tenant_id = x.tenant_id and p.id = x.payment_id where x.tenant_id = i.tenant_id and x.invoice_id = i.id and p.status = 'received'), 0) > i.grand_total - i.amount_credited + 0.009 as over
         from invoices i where i.tenant_id = $1 and i.id = $2`,
      [ctx.tenantId, a.invoiceId],
    );
    if (cap?.over) throw badRequest('That is more than the invoice balance');
    touched.add(a.invoiceId);
  }
  await ctx.tx.query(`update payments set amount_allocated = (select coalesce(sum(amount), 0) from payment_allocations where tenant_id = $1 and payment_id = $2) where tenant_id = $1 and id = $2`, [ctx.tenantId, paymentId]);
  // the exchange difference depends on which invoices the payment settles
  if (p.currency && p.currency !== 'INR') await repost(ctx.tx, ctx.tenantId, 'payment', paymentId);
  const events: RecordEvent[] = [];
  for (const i of touched) events.push(...(await refreshInvoicePaid(ctx, i)));
  if (p.sales_order_id) events.push(...(await refreshOrderPaid(ctx, String(p.sales_order_id))));
  return events;
}

export async function voidPayment(ctx: RecordCtx, id: string, reason: string): Promise<RecordEvent[]> {
  const { row } = await loadRow(ctx, 'payment', id, 'update', true);
  if (row.status === 'void') throw badRequest('Already void');
  await retentionOnVoid(ctx, id, `Receipt void: ${reason}`);
  const invs = await ctx.tx.query<{ invoice_id: string }>(`delete from payment_allocations where tenant_id = $1 and payment_id = $2 returning invoice_id`, [ctx.tenantId, id]);
  await ctx.tx.query(`update payments set status = 'void', amount_allocated = 0, void_reason = $3 where tenant_id = $1 and id = $2`, [ctx.tenantId, id, reason]);
  if (row.milestone_id) {
    await ctx.tx.query(`update order_milestones set amount_paid = greatest(amount_paid - $3, 0), status = case when status = 'paid' then 'due' else status end, paid_at = null where tenant_id = $1 and id = $2`, [ctx.tenantId, row.milestone_id, row.amount]);
  }
  await repost(ctx.tx, ctx.tenantId, 'payment', id);
  const events: RecordEvent[] = [{ objectKey: 'payment', recordId: id, kind: 'updated', changes: { status: ['received', 'void'] } }];
  for (const i of invs) events.push(...(await refreshInvoicePaid(ctx, i.invoice_id)));
  if (row.sales_order_id) events.push(...(await refreshOrderPaid(ctx, String(row.sales_order_id))));
  return events;
}

export async function getPayment(ctx: RecordCtx, id: string) {
  const { obj, row } = await loadRow(ctx, 'payment', id, 'read');
  const allocations = await ctx.tx.query(
    `select a.invoice_id, a.amount::float8 as amount, i.invoice_number, i.invoice_date, i.grand_total::float8 as grand_total, i.balance_due::float8 as balance_due
       from payment_allocations a join invoices i on i.tenant_id = a.tenant_id and i.id = a.invoice_id where a.tenant_id = $1 and a.payment_id = $2`,
    [ctx.tenantId, id],
  );
  const open = row.status === 'received'
    ? await ctx.tx.query(
        `select id, invoice_number, invoice_date, due_date, grand_total::float8 as grand_total, balance_due::float8 as balance_due from invoices
          where tenant_id = $1 and account_id = $2 and doc_type = 'tax_invoice' and status in ('issued', 'partially_paid') and deleted_at is null order by due_date nulls last, invoice_date`,
        [ctx.tenantId, row.account_id],
      )
    : [];
  return { payment: { ...toDto(obj, row, ctx.principal.permissions), void_reason: row.void_reason ?? null, milestone_id: row.milestone_id ?? null }, allocations, openInvoices: open };
}

/** Milestone payment with the billing app on: a receipt against the order, applied to the milestone's invoice when there is one. */
export async function milestoneReceipt(ctx: RecordCtx, orderId: string, milestoneId: string, amount: number, note: string | null) {
  const m = await ctx.tx.one<{ invoice_id: string | null; name: string }>(`select invoice_id, name from order_milestones where tenant_id = $1 and order_id = $2 and id = $3`, [ctx.tenantId, orderId, milestoneId]);
  if (!m) throw notFound();
  let alloc: { invoiceId: string; amount: number }[] | null = null;
  if (m.invoice_id) {
    const inv = await ctx.tx.one<{ status: string; balance_due: string }>(`select status, balance_due from invoices where tenant_id = $1 and id = $2`, [ctx.tenantId, m.invoice_id]);
    if (inv && ['issued', 'partially_paid'].includes(inv.status)) alloc = [{ invoiceId: m.invoice_id, amount: r2(Math.min(amount, Number(inv.balance_due))) }];
  }
  return recordPayment(ctx, { salesOrderId: orderId, milestoneId, amount, reference: note, notes: `Milestone: ${m.name}`, allocations: alloc });
}

// ---------------------------------------------------------------------------------- receivables
export async function receivables(ctx: RecordCtx) {
  // aging covers the invoices (and receipts) this person may see
  const p = new Params();
  p.add(ctx.tenantId);
  const vis = `i.id in (select r.id from invoices r where ${visibilityWhere(ctx, 'invoice', p).join(' and ')})`;
  const rows = await ctx.tx.query<Record<string, unknown>>(
    `select a.id as account_id, a.name, count(*)::int as invoices,
            sum(i.balance_due)::float8 as outstanding,
            sum(i.balance_due) filter (where i.due_date >= current_date or i.due_date is null)::float8 as not_due,
            sum(i.balance_due) filter (where current_date - i.due_date between 1 and 30)::float8 as d1_30,
            sum(i.balance_due) filter (where current_date - i.due_date between 31 and 60)::float8 as d31_60,
            sum(i.balance_due) filter (where current_date - i.due_date between 61 and 90)::float8 as d61_90,
            sum(i.balance_due) filter (where current_date - i.due_date > 90)::float8 as d90,
            min(i.due_date) as oldest_due
       from invoices i join accounts a on a.tenant_id = i.tenant_id and a.id = i.account_id
      where i.tenant_id = $1 and i.doc_type = 'tax_invoice' and i.status in ('issued', 'partially_paid') and i.deleted_at is null and i.balance_due > 0 and ${vis}
      group by a.id, a.name order by outstanding desc limit 500`,
    p.values,
  );
  let unapplied: { v: string } | null = { v: '0' };
  if (objectPerm(ctx.principal.permissions, 'payment').read !== 'none') {
    const pp = new Params();
    pp.add(ctx.tenantId);
    unapplied = await ctx.tx.one<{ v: string }>(
      `select coalesce(sum(x.unallocated), 0) v from payments x where x.tenant_id = $1 and x.status = 'received' and x.deleted_at is null and x.id in (select r.id from payments r where ${visibilityWhere(ctx, 'payment', pp).join(' and ')})`,
      pp.values,
    );
  }
  const totals = rows.reduce<Record<string, number>>((t, r) => {
    for (const k of ['outstanding', 'not_due', 'd1_30', 'd31_60', 'd61_90', 'd90']) t[k] = r2((t[k] ?? 0) + Number(r[k] ?? 0));
    return t;
  }, {});
  return { items: rows, totals: { ...totals, unapplied: Number(unapplied?.v ?? 0) } };
}

/** Overdue reminders (cron): one notification per invoice to its owner. */
export async function sweepOverdue(ctx: { tx: RecordCtx['tx'] }, tenantId: string) {
  const rows = await ctx.tx.query<{ id: string; invoice_number: string; buyer_name: string | null; owner_id: string | null; balance_due: string }>(
    `update invoices set overdue_notified_at = now()
      where tenant_id = $1 and status in ('issued', 'partially_paid') and doc_type = 'tax_invoice' and due_date < current_date and overdue_notified_at is null and deleted_at is null and balance_due > 0
      returning id, invoice_number, buyer_name, owner_id, balance_due`,
    [tenantId],
  );
  for (const r of rows) {
    if (!r.owner_id) continue;
    await ctx.tx.query(`insert into notifications (tenant_id, user_id, kind, title, body, link) values ($1,$2,'invoice',$3,$4,$5)`, [
      tenantId, r.owner_id, `Overdue: ${r.invoice_number}`, `${r.buyer_name ?? ''} · ₹${Number(r.balance_due).toLocaleString('en-IN')} outstanding`, `/o/invoice/${r.id}`,
    ]);
  }
}

export function billingEnabled(ctx: RecordCtx) {
  return enabledApps(ctx.meta).has('billing');
}

