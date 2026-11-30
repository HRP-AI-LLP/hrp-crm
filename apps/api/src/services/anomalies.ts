/**
 * Risks & anomalies: a single cross-module feed that surfaces things worth a second look — overdue
 * receivables (worse when the customer still has an active project), loss-making customers and
 * products, and unusual spend. It reads the same ledger / CRM / projects data the rest of the app
 * uses, so no new storage and nothing to keep in sync; it is a read-only analysis run on demand.
 */
import { r2 } from './books/ledger';
import { assertMargins, productProfitability, profitability, todayIst } from './industry/core';
import type { RecordCtx } from './records';

const num = (v: unknown) => Number(v ?? 0) || 0;
const inr = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;

export type Severity = 'high' | 'medium' | 'low';
export interface Anomaly {
  kind: string;
  severity: Severity;
  title: string;
  detail: string;
  value: number | null;
  link: string | null;
}

export async function anomalies(ctx: RecordCtx, q: { from: string; to: string }) {
  assertMargins(ctx);
  const items: Anomaly[] = [];

  // 1) overdue receivables — and whether the customer still has an active project (the higher risk)
  const overdue = await ctx.tx.query<{ account_id: string | null; name: string | null; overdue: string; oldest_days: number; invoices: number; active_projects: number }>(
    `select i.account_id, a.name,
            sum(i.balance_due) as overdue,
            max((current_date - i.due_date))::int as oldest_days,
            count(*)::int as invoices,
            (select count(*)::int from projects p where p.tenant_id = i.tenant_id and p.account_id = i.account_id and p.status = 'active' and p.deleted_at is null) as active_projects
       from invoices i left join accounts a on a.tenant_id = i.tenant_id and a.id = i.account_id
      where i.tenant_id = $1 and i.deleted_at is null and i.doc_type = 'tax_invoice' and i.status in ('issued', 'partially_paid')
        and i.balance_due > 0 and i.due_date is not null and i.due_date < current_date
      group by i.account_id, a.name
      order by sum(i.balance_due) desc
      limit 20`,
    [ctx.tenantId],
  );
  for (const o of overdue) {
    const amt = num(o.overdue);
    if (amt <= 0) continue;
    const withProject = o.active_projects > 0;
    items.push({
      kind: withProject ? 'overdue_with_active_project' : 'overdue_receivable',
      severity: withProject || o.oldest_days > 60 ? 'high' : 'medium',
      title: `${o.name ?? 'A customer'} — ${inr(amt)} overdue${withProject ? ', active project running' : ''}`,
      detail: `${o.invoices} invoice(s), oldest ${o.oldest_days} day(s) past due${withProject ? `; ${o.active_projects} active project(s) still delivering to a late payer` : ''}.`,
      value: r2(amt),
      link: o.account_id ? `/o/account/${o.account_id}` : null,
    });
  }

  // 2) loss-making customers (cost to serve exceeds revenue)
  const prof = await profitability(ctx, { from: q.from, to: q.to });
  for (const r of prof.rows.filter((x) => x.margin < 0).slice(0, 6)) {
    items.push({
      kind: 'loss_making_customer',
      severity: 'medium',
      title: `${r.name} is loss-making`,
      detail: `Margin ${inr(r.margin)} on revenue ${inr(r.revenue)}${r.marginPct != null ? ` (${r.marginPct}%)` : ''} — cost to serve exceeds revenue this period.`,
      value: r2(r.margin),
      link: `/o/account/${r.accountId}`,
    });
  }

  // 3) products sold below cost
  const pp = await productProfitability(ctx, { from: q.from, to: q.to });
  for (const r of pp.rows.filter((x) => x.margin < 0).slice(0, 6)) {
    items.push({
      kind: 'negative_margin_product',
      severity: 'medium',
      title: `${r.name} sold below cost`,
      detail: `Margin ${inr(r.margin)} on ${inr(r.revenue)} revenue${r.marginPct != null ? ` (${r.marginPct}%)` : ''} across ${r.units} unit(s) — price may be under landed cost.`,
      value: r2(r.margin),
      link: `/o/product/${r.productId}`,
    });
  }

  // 4) unusual spend — a bill or expense well above the vendor's trailing-12-month average
  const spikes = await ctx.tx.query<{ id: string; kind: string; ref: string | null; vendor: string | null; amount: string; avg_amt: string; txn_date: string }>(
    `with recent as (
        select vendor_id, grand_total as amount, bill_date as txn_date, id, 'bill' as kind, bill_number as ref
          from bills where tenant_id = $1 and deleted_at is null and doc_type = 'bill' and status <> 'void' and bill_date between $2::date and $3::date and vendor_id is not null
        union all
        select vendor_id, amount, expense_date as txn_date, id, 'expense' as kind, name as ref
          from expenses where tenant_id = $1 and deleted_at is null and status not in ('draft', 'rejected', 'void') and expense_date between $2::date and $3::date and vendor_id is not null
      ),
      hist as (
        select vendor_id, avg(amt) as avg_amt, count(*) as n from (
          select vendor_id, grand_total as amt from bills where tenant_id = $1 and deleted_at is null and doc_type = 'bill' and status <> 'void' and bill_date >= ($3::date - interval '365 days') and vendor_id is not null
          union all
          select vendor_id, amount from expenses where tenant_id = $1 and deleted_at is null and status not in ('draft', 'rejected', 'void') and expense_date >= ($3::date - interval '365 days') and vendor_id is not null
        ) h group by vendor_id having count(*) >= 3
      )
      select r.id, r.kind, r.ref, v.name as vendor, r.amount, h.avg_amt, r.txn_date::text
        from recent r join hist h on h.vendor_id = r.vendor_id
        left join vendors v on v.tenant_id = $1 and v.id = r.vendor_id
       where r.amount > greatest(10000, h.avg_amt * 3)
       order by r.amount desc limit 10`,
    [ctx.tenantId, q.from, q.to],
  );
  for (const s of spikes) {
    const amt = num(s.amount);
    const avg = num(s.avg_amt);
    items.push({
      kind: 'unusual_spend',
      severity: amt > avg * 5 ? 'high' : 'medium',
      title: `Unusual ${s.kind} — ${inr(amt)} to ${s.vendor ?? 'a vendor'}`,
      detail: `${s.ref ?? s.kind} is ${avg > 0 ? `${(amt / avg).toFixed(1)}×` : 'well above'} this vendor's usual ${inr(avg)}.`,
      value: r2(amt),
      link: `/o/${s.kind}/${s.id}`,
    });
  }

  const order: Record<Severity, number> = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => order[a.severity] - order[b.severity] || (b.value ?? 0) - (a.value ?? 0));
  const counts = { high: items.filter((i) => i.severity === 'high').length, medium: items.filter((i) => i.severity === 'medium').length, low: items.filter((i) => i.severity === 'low').length, total: items.length };
  return { from: q.from, to: q.to, generatedAt: todayIst(), items, counts };
}
