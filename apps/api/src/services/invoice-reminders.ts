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
import { autoSendInvoice } from './invoice-send';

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
