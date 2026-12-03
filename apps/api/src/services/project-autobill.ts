/**
 * Automated billing for a project. A per-project recurring profile (kind = invoice, template.autoBill)
 * rides the daily recurring-invoice sweep and runs in one of two modes:
 *
 *  - time  — each run calls invoiceFromTime to turn the project's unbilled billable time into an invoice
 *            (project currency, zero-rated for exports under LUT, with the project's forex charge). Set-up
 *            also aligns the project so invoices raised by hand match.
 *  - fixed — each run raises a flat recurring invoice (a maintenance retainer, e.g. ₹1,200/month incl GST)
 *            from stored lines, exactly like any recurring invoice.
 *
 * Either way the invoice is a draft unless the profile is set to finalize automatically.
 */
import { z } from 'zod';
import { badRequest } from '../lib/errors';
import { listRecurring, saveRecurring } from './books/setup';
import { projectAccess } from './projects';
import type { RecordCtx } from './records';

export const autoBillSchema = z
  .object({
    mode: z.enum(['time', 'fixed']).default('time'),
    frequency: z.enum(['weekly', 'monthly', 'quarterly']).default('monthly'),
    /** finalize each run automatically (GST number + posting), or leave a draft to review */
    autoIssue: z.boolean().default(false),
    /** currency to bill in (defaults to the project's); non-INR is treated as an export under LUT */
    currency: z.string().trim().length(3).toUpperCase().nullish(),
    /** payment terms that set the due date (e.g. net_7 = due a week after the invoice date) */
    paymentTerms: z.enum(['due_on_receipt', 'net_7', 'net_15', 'net_30', 'net_45', 'net_60', 'end_of_month', 'end_of_next_month']).nullish(),
    // time mode
    grouping: z.enum(['task', 'person', 'detailed']).default('task'),
    rate: z.number().min(0).nullish(),
    forexPct: z.number().min(0).max(100).nullish(),
    /** time mode only: also set the project's currency / rate / billing method so manual invoices match */
    alignProject: z.boolean().default(true),
    // fixed mode
    amount: z.number().min(0).max(1e9).nullish(),
    label: z.string().trim().max(200).nullish(),
    taxRate: z.number().min(0).max(100).nullish(),
    /** fixed mode: the amount already includes GST (₹1,200 incl GST) */
    taxInclusive: z.boolean().default(false),
    /** when a monthly invoice is raised: on the 1st of the month, or at month-end (default) */
    billOn: z.enum(['month_start', 'month_end']).default('month_end'),
    /** automatically email each generated invoice (to the customer's contacts) once it is issued */
    sendEmail: z.boolean().default(false),
    /** automatically WhatsApp each generated invoice, via an approved utility template */
    sendWhatsapp: z.boolean().default(false),
    waTemplateId: z.string().uuid().nullish(),
  })
  .refine((v) => v.mode !== 'fixed' || (v.amount != null && v.amount > 0), { message: 'Enter the fixed amount to bill', path: ['amount'] })
  .refine((v) => !v.sendWhatsapp || !!v.waTemplateId, { message: 'Choose a WhatsApp template to auto-send on', path: ['waTemplateId'] });
export type AutoBillInput = z.infer<typeof autoBillSchema>;

const IST = 5.5 * 3_600_000;
const lastDayOfMonth = () => {
  const d = new Date(Date.now() + IST);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
};
// the 1st of next month (so a monthly retainer set up mid-month starts cleanly next month)
const firstOfNextMonth = () => {
  const d = new Date(Date.now() + IST);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
};
const nextFriday = () => {
  const d = new Date(Date.now() + IST);
  const add = (5 - d.getUTCDay() + 7) % 7 || 7; // the coming Friday (never today)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add)).toISOString().slice(0, 10);
};

/** The project's automated-billing profile, if it has one. */
export async function getAutoBill(ctx: RecordCtx, projectId: string) {
  const { project } = await projectAccess(ctx, projectId, 'view');
  const paymentTerms = ((project.custom as { paymentTerms?: string } | null)?.paymentTerms ?? null) as string | null;
  const profiles = (await listRecurring(ctx)) as Record<string, any>[];
  const p = profiles.find((x) => x.project_id === projectId && x.kind === 'invoice' && (x.template?.autoBill || x.template?.fromTime));
  if (!p) return { profile: null as null, paymentTerms };
  const t = p.template ?? {};
  const mode = (t.autoBill?.mode ?? (t.fromTime ? 'time' : 'fixed')) as 'time' | 'fixed';
  const line = Array.isArray(t.lines) ? t.lines[0] : null;
  return {
    profile: {
      id: p.id as string,
      mode,
      frequency: p.frequency as string,
      status: p.status as string,
      nextDate: p.next_date as string,
      lastRunAt: p.last_run_at as string | null,
      lastDocId: p.last_doc_id as string | null,
      runs: p.runs as number,
      autoIssue: p.auto_issue as boolean,
      lastError: p.last_error as string | null,
      // time mode
      grouping: (t.fromTime?.grouping ?? 'task') as string,
      rate: (t.fromTime?.rate ?? null) as number | null,
      forexPct: (t.fromTime?.forexPct ?? null) as number | null,
      // fixed mode
      amount: (line?.unitPrice ?? null) as number | null,
      label: (line?.name ?? null) as string | null,
      taxRate: (line?.taxRate ?? null) as number | null,
      taxInclusive: !!t.values?.tax_inclusive,
      currency: (t.values?.currency ?? null) as string | null,
      billOn: (t.autoBill?.billOn ?? 'month_end') as 'month_start' | 'month_end',
      sendEmail: !!t.autoSend?.email,
      sendWhatsapp: !!t.autoSend?.whatsapp,
      waTemplateId: (t.autoSend?.waTemplateId ?? null) as string | null,
    },
    paymentTerms,
  };
}

/** Create or update the project's automated-billing profile. */
export async function setupAutoBill(ctx: RecordCtx, projectId: string, input: AutoBillInput) {
  const { project } = await projectAccess(ctx, projectId, 'manage');
  if (!project.account_id) throw badRequest("Set the project's customer first (Edit details)");
  const currency = input.currency ?? String(project.currency ?? 'INR');
  const isExport = currency !== 'INR';
  const startDate = input.frequency === 'weekly' ? nextFriday() : input.billOn === 'month_start' ? firstOfNextMonth() : lastDayOfMonth();
  const autoSend = { email: !!input.sendEmail, whatsapp: !!input.sendWhatsapp, waTemplateId: input.sendWhatsapp ? (input.waTemplateId ?? null) : null };

  // remember the payment terms on the project so both automated and hand-raised invoices use them
  if (input.paymentTerms != null)
    await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{paymentTerms}', to_jsonb($3::text)) where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, input.paymentTerms]);
  const terms = input.paymentTerms ?? ((project.custom as { paymentTerms?: string } | null)?.paymentTerms ?? null);

  let template: Record<string, any>;
  let name: string;

  if (input.mode === 'fixed') {
    const label = (input.label || `${project.name} — monthly maintenance`).slice(0, 200);
    const taxRate = input.taxRate ?? (isExport ? 0 : 18);
    template = {
      autoBill: { mode: 'fixed', billOn: input.billOn },
      autoSend,
      values: { account_id: project.account_id, currency, tax_inclusive: !!input.taxInclusive, name: label, subject: label, ...(terms ? { payment_terms: terms } : {}) },
      lines: [{ name: label, description: null, hsnSac: project.hsn_sac ?? null, unit: null, quantity: 1, unitPrice: input.amount, discountPct: 0, taxRate, isService: true }],
    };
    name = `${project.name} — recurring ${label}`.slice(0, 150);
  } else {
    // time mode: align the project so hand-raised invoices match too
    if (input.alignProject) {
      await ctx.tx.query(
        `update projects set currency = $3, billing_method = 'time_project_rate',
                project_rate = coalesce($4, project_rate),
                tax_rate = case when $5 then 0 else tax_rate end
          where tenant_id = $1 and id = $2`,
        [ctx.tenantId, projectId, currency, input.rate ?? null, isExport],
      );
      if (input.forexPct != null)
        await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{forexPct}', to_jsonb($3::numeric)) where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, input.forexPct]);
    }
    template = { autoBill: { mode: 'time', billOn: input.billOn }, autoSend, fromTime: { projectId, grouping: input.grouping, rate: input.rate ?? null, forexPct: input.forexPct ?? null } };
    name = `${project.name} — auto-bill time`.slice(0, 150);
  }

  const existing = (await getAutoBill(ctx, projectId)).profile;
  const r = await saveRecurring(ctx, existing?.id ?? null, { name, kind: 'invoice', template, frequency: input.frequency, every: 1, startDate, autoIssue: input.autoIssue });
  if (!r) throw badRequest('Could not set up automated billing');
  await ctx.tx.query(`update recurring_profiles set project_id = $3, account_id = $4, deal_id = coalesce(deal_id, $5), status = 'active' where tenant_id = $1 and id = $2`, [ctx.tenantId, r.id, projectId, project.account_id, project.deal_id ?? null]);
  return { id: r.id };
}

export async function removeAutoBill(ctx: RecordCtx, projectId: string) {
  const existing = (await getAutoBill(ctx, projectId)).profile;
  if (existing) await ctx.tx.query(`delete from recurring_profiles where tenant_id = $1 and id = $2`, [ctx.tenantId, existing.id]);
  return { removed: !!existing };
}
