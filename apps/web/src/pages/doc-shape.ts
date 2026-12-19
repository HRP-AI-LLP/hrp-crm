/**
 * Pure data shaping for printable documents (orders, POs, invoices) + their source endpoints.
 * Kept separate from the DocPrint page so callers (e.g. DSC signing) can shape a document without
 * pulling the heavy print page (react-query, qrcode, template renderer) into their bundle.
 */
import { type DocLabels, type QuoteDoc } from '../components/QuoteDocument';
import { date } from '../lib/format';

type Json = Record<string, any>;

const TERMS: Record<string, string> = { due_on_receipt: 'Due on receipt', end_of_month: 'Due end of the month', end_of_next_month: 'Due end of next month' };
for (const n of [7, 15, 30, 45, 60]) TERMS[`net_${n}`] = `Net ${n} days`;

/** Builds the printable document (shared A4 layout) for orders, purchase orders and invoices. */
export function shape(kind: string, d: Json): { doc: QuoteDoc; labels: DocLabels; back: string } | null {
  if (kind === 'sales_order') {
    const o = d.order;
    const acc = d.account;
    const billTo = { ...(o.bill_to ?? {}), name: acc?.name ?? o.bill_to?.name, state: o.bill_to?.state ?? acc?.state ?? '', gstin: o.bill_to?.gstin ?? acc?.gstin ?? '', address: o.site_address ?? o.bill_to?.address ?? acc?.address ?? '' };
    return {
      doc: { quote: { ...o, bill_to: billTo, doc_date: o.order_date }, lines: d.lines, account: acc, contact: null, company: d.company },
      labels: {
        title: 'Order confirmation',
        numberLabel: 'Order #',
        number: o.order_number,
        party: 'Customer',
        rows: [
          ...(o.customer_ref ? ([["Your order / contract", `${o.customer_ref}${o.customer_ref_date ? ` dt. ${date(o.customer_ref_date)}` : ''}`]] as [string, string][]) : []),
          ...(o.expected_delivery_date ? ([['Delivery by', date(o.expected_delivery_date)]] as [string, string][]) : []),
        ],
      },
      back: `/o/sales_order/${o.id}`,
    };
  }
  if (kind === 'purchase_order') {
    const p = d.po;
    const v = d.vendor ?? {};
    return {
      doc: { quote: { ...p, bill_to: { name: v.name, address: [v.address, v.city].filter(Boolean).join(', '), state: v.state ?? '', gstin: v.gstin ?? '' }, doc_date: p.order_date }, lines: d.lines, account: null, contact: null, company: d.company },
      labels: {
        title: 'Purchase order',
        numberLabel: 'PO #',
        number: p.po_number,
        party: 'Vendor',
        rows: [...(p.expected_date ? ([['Deliver by', date(p.expected_date)]] as [string, string][]) : []), ...(v.payment_terms_days ? ([['Payment terms', `${v.payment_terms_days} days`]] as [string, string][]) : [])],
      },
      back: `/o/purchase_order/${p.id}`,
    };
  }
  if (kind === 'invoice') {
    const i = d.invoice;
    const cn = i.doc_type === 'credit_note';
    const billTo = { name: i.buyer_name ?? d.account?.name, address: i.buyer_address ?? [d.account?.address, d.account?.city, d.account?.pincode].filter(Boolean).join(', '), country: i.buyer_country ?? d.account?.country ?? '', state: i.place_of_supply ?? i.buyer_state ?? d.account?.state ?? '', gstin: i.buyer_gstin ?? d.account?.gstin ?? '' };
    const rows: [string, string][] = [];
    if (i.customer_ref) rows.push(["Buyer's order / contract", `${i.customer_ref}${i.customer_ref_date ? ` dt. ${date(i.customer_ref_date)}` : ''}`]);
    if (i.payment_terms && i.payment_terms !== 'custom' && !cn) rows.push(['Terms', TERMS[i.payment_terms] ?? String(i.payment_terms).replace(/_/g, ' ')]);
    if (i.due_date && !cn) rows.push(['Due date', date(i.due_date)]);
    if (i.place_of_supply) rows.push(['Place of supply', `${i.place_of_supply}${i.pos_code ? ` (${i.pos_code})` : ''}`]);
    if (i.reverse_charge) rows.push(['Reverse charge', 'Yes']);
    if (i.irn && !i.irn_cancelled_at) {
      if (!i.irn_qr) rows.push(['IRN', `${String(i.irn).slice(0, 20)}…`]);
      if (i.ack_no) rows.push(['Ack no. / date', `${i.ack_no}${i.ack_date ? ` · ${date(i.ack_date)}` : ''}`]);
    }
    if (i.ewb_no) rows.push(['E-way bill', `${i.ewb_no}${i.ewb_date ? ` · ${date(i.ewb_date)}` : ''}`]);
    // the letterhead's state must be the seller state snapshot so CGST/SGST vs IGST prints as issued
    const company = { ...d.company, state: i.seller_state ?? d.company.state, gstin: i.seller_gstin ?? d.company.gstin };
    // a subject that describes what is billed, not the customer's name (e.g. "Maintenance" or "Website, Hosting")
    const lineNames = [...new Set((d.lines as Json[]).map((l) => String(l.name ?? '').trim()).filter(Boolean))];
    const subject = (i.subject && String(i.subject).trim()) || (lineNames.length ? lineNames.slice(0, 3).join(', ') + (lineNames.length > 3 ? '…' : '') : cn ? 'Credit note' : 'Tax invoice');
    return {
      doc: { quote: { ...i, bill_to: billTo, doc_date: i.invoice_date, status: 'issued', valid_until: null, subject }, lines: d.lines, account: d.account, contact: null, company },
      labels: {
        title: cn ? 'Credit note' : i.doc_type === 'proforma' ? 'Proforma invoice' : i.status === 'draft' ? 'Tax invoice (draft)' : 'Tax invoice',
        numberLabel: cn ? 'Credit note #' : 'Invoice #',
        number: i.invoice_number ?? 'DRAFT',
        party: 'Bill to',
        rows,
        footerNote: [i.supply_type === 'intra' ? 'Supply within the state: CGST + SGST' : i.supply_type === 'inter' ? 'Inter-state supply: IGST' : '', d.bankDetails ? `\n${d.bankDetails}` : ''].join(''),
        upi: d.upi ?? null,
        razorpay: d.razorpay ?? null,
      },
      back: `/o/invoice/${i.id}`,
    };
  }
  if (kind === 'job_work') {
    // delivery challan for goods sent for job work (CGST rule 55; ITC-04 reports it)
    const j = d.jobWork;
    const v = d.vendor ?? {};
    const lines = (d.lines as Json[]).map((l) => {
      const taxable = Math.round(Number(l.sent_qty || l.quantity) * Number(l.unit_cost) * 100) / 100;
      // no tax is charged on goods sent for job work: the rate is shown, the value is the taxable value only
      return { name: l.product, hsnSac: l.hsn_sac, unit: l.unit, quantity: Number(l.sent_qty || l.quantity), unitPrice: Number(l.unit_cost), discountPct: 0, taxRate: Number(l.tax_rate ?? 0), lineSubtotal: taxable, lineTax: 0, lineTotal: taxable };
    });
    const subtotal = lines.reduce((s, l) => s + l.lineSubtotal, 0);
    const rows: [string, string][] = [['Purpose', 'Sent for job work (not a supply)']];
    if (j.process) rows.push(['Process', j.process]);
    if (j.expected_date) rows.push(['Expected back', date(j.expected_date)]);
    if (j.vehicle_number) rows.push(['Vehicle no.', j.vehicle_number]);
    return {
      doc: {
        quote: { ...j, bill_to: { name: v.name, address: [v.address, v.city].filter(Boolean).join(', '), state: v.state ?? '', gstin: v.gstin ?? '' }, doc_date: j.sent_date, subtotal, tax_total: 0, grand_total: subtotal, discount_total: 0, round_off: 0, status: 'issued', valid_until: null },
        lines,
        account: null,
        contact: null,
        company: d.company,
      },
      labels: { title: 'Delivery challan', numberLabel: 'Challan #', number: j.challan_number ?? 'Not sent yet', party: 'Job worker', rows, footerNote: `Goods sent under section 143 of the CGST Act for processing and return. No tax is charged; values are the taxable value of the goods.${j.challan_number ? '' : '\nDRAFT: not sent yet.'}` },
      back: `/o/job_work/${j.id}`,
    };
  }
  return null;
}

export const SOURCES: Record<string, (id: string) => string> = {
  sales_order: (id) => `/api/v1/orders/${id}`,
  purchase_order: (id) => `/api/v1/purchase-orders/${id}`,
  invoice: (id) => `/api/v1/invoices/${id}`,
  job_work: (id) => `/api/v1/mfg/job-works/${id}`,
};
