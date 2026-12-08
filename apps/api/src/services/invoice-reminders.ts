/**
 * Automatic payment-due reminders. Run from the reminder cron (reminders.ts) once per tenant. For each
 * unpaid tax invoice that has reached a reminder point — 3 days before due, 1 day before, on the due
 * date, then once a week while overdue — the customer is sent the invoice again (email + WhatsApp, via
 * the same senders used elsewhere, which carry the amount and a view-&-pay link). At most one reminder
 * per invoice per day. ON by default; a tenant opts out with settings.billing.paymentReminders = false.
 */
import type { Env } from '../env';
import type { Db } from '../lib/db';
import type { RecordCtx } from './records';
import { autoSendInvoice, invoiceRecipients } from './invoice-send';

/** The approved WhatsApp "invoice_ready" template for this tenant, if any (used to remind on WhatsApp). */
async function invoiceWaTemplateId(tx: RecordCtx['tx'], tenantId: string): Promise<string | null> {
  const t = await tx.one<{ id: string }>(
    `select t.id from wa_templates t join channel_accounts ca on ca.tenant_id = t.tenant_id and ca.id = t.channel_account_id and ca.channel = 'whatsapp' and ca.status = 'active'
      where t.tenant_id = $1 and t.status = 'APPROVED' and t.name = 'invoice_ready' order by t.synced_at desc limit 1`,
    [tenantId],
  );
  return t?.id ?? null;
}

/**
 * Send one payment reminder for an invoice now, by hand (the "Send reminder" button). Same channels and
 * templates as the automatic sweep: the invoice again by email and, if an approved template and a mobile
 * number are on file, WhatsApp. Marks last_payment_reminder_on so the automatic sweep won't double-send
 * the same day, and records it on the invoice's timeline. Throws a readable error the UI can show.
 */
export async function sendInvoiceReminder(ctx: RecordCtx, env: Env, id: string): Promise<{ email: boolean; whatsapp: boolean; sentAt: string }> {
  if (!env.APP_HOST) throw new Error('No public site is configured, so there is no link to send.');
  const inv = await ctx.tx.one<{ status: string; balance: number; doc_type: string }>(
    `select status, balance_due::float8 as balance, doc_type from invoices where tenant_id = $1 and id = $2 and deleted_at is null`,
    [ctx.tenantId, id],
  );
  if (!inv) throw new Error('Invoice not found.');
  if (inv.doc_type !== 'tax_invoice') throw new Error('Reminders are only for issued tax invoices.');
  if (!['issued', 'partially_paid'].includes(inv.status) || inv.balance <= 0.5) throw new Error('This invoice has nothing outstanding to remind about.');
  const r = await invoiceRecipients(ctx, id).catch(() => null);
  const hasEmail = !!(r && (r.buyerEmail || r.contacts.some((c) => c.email)));
  const waTemplateId = await invoiceWaTemplateId(ctx.tx, ctx.tenantId);
  const whatsapp = !!(r && r.buyerPhone && waTemplateId);
  if (!hasEmail && !whatsapp) throw new Error('No email or WhatsApp number on file for this customer — add one on their account first.');
  await autoSendInvoice(ctx, env, id, { email: hasEmail, whatsapp, waTemplateId });
  await ctx.tx.query(`update invoices set last_payment_reminder_on = current_date where tenant_id = $1 and id = $2`, [ctx.tenantId, id]);
  await ctx.tx
    .query(`insert into activities (tenant_id, kind, subject, related_object, related_id) values ($1,'system',$2,'invoice',$3)`, [
      ctx.tenantId,
      `Payment reminder sent by hand (${[hasEmail ? 'email' : null, whatsapp ? 'WhatsApp' : null].filter(Boolean).join(' & ')})`,
      id,
    ])
    .catch(() => {});
  return { email: hasEmail, whatsapp, sentAt: new Date().toISOString() };
}

export async function sweepInvoiceReminders(env: Env, db: Db, tenantId: string): Promise<void> {
  if (!env.APP_HOST) return; // no public base to link to (e.g. local dev)
  const head = await db.tx({ tenantId }, async (tx) => {
    const on = await tx.one<{ v: boolean }>(`select coalesce(settings -> 'billing' ->> 'paymentReminders', 'true') <> 'false' as v from tenants where id = $1`, [tenantId]);
    if (!on?.v) return null;
    const items = await tx.query<{ id: string }>(
      `select i.id
         from invoices i
        where i.tenant_id = $1 and i.doc_type = 'tax_invoice' and i.status in ('issued', 'partially_paid') and i.deleted_at is null and i.balance_due > 0
          and (i.last_payment_reminder_on is null or i.last_payment_reminder_on < current_date)
          and ( (i.due_date - current_date) in (3, 1, 0)
                or (i.due_date < current_date and (i.last_payment_reminder_on is null or current_date - i.last_payment_reminder_on >= 7)) )
        order by i.due_date limit 50`,
      [tenantId],
    );
    if (!items.length) return null;
    // mark first so a cron retry (or a failed send) never double-sends within the same day
    await tx.query(`update invoices set last_payment_reminder_on = current_date where tenant_id = $1 and id = any($2::uuid[])`, [tenantId, items.map((i) => i.id)]);
    const owner = await tx.one<{ id: string }>(`select id from users where tenant_id = $1 and is_owner and status = 'active' limit 1`, [tenantId]);
    const waTpl = await tx.one<{ id: string }>(
      `select t.id from wa_templates t join channel_accounts ca on ca.tenant_id = t.tenant_id and ca.id = t.channel_account_id and ca.channel = 'whatsapp' and ca.status = 'active'
        where t.tenant_id = $1 and t.status = 'APPROVED' and t.name = 'invoice_ready' order by t.synced_at desc limit 1`,
      [tenantId],
    );
    return { ids: items.map((i) => i.id), ownerId: owner?.id ?? null, waTemplateId: waTpl?.id ?? null };
  });
  if (!head || !head.ownerId) return;
  const ctxFor = (tx: RecordCtx['tx']) => ({ tx, tenantId, principal: { user: { id: head.ownerId } } }) as RecordCtx;
  for (const id of head.ids) {
    // each send in its own short transaction; failures are logged by autoSendInvoice and never block the rest
    await db.tx({ tenantId }, (tx) => autoSendInvoice(ctxFor(tx), env, id, { email: true, whatsapp: !!head.waTemplateId, waTemplateId: head.waTemplateId })).catch(() => {});
  }
}
