/**
 * Automated time billing for a project. A per-project recurring profile (kind = invoice, template =
 * { fromTime }) rides the daily recurring-invoice sweep: on each run it calls invoiceFromTime to turn
 * the project's unbilled billable time into a draft invoice (in the project's currency, zero-rated for
 * exports under LUT, with the project's forex charge). Setting it up also aligns the project's billing
 * so every invoice — automated or raised by hand — bills at the agreed rate in the right currency.
 */
import { z } from 'zod';
import { badRequest } from '../lib/errors';
import { listRecurring, saveRecurring } from './books/setup';
import { projectAccess } from './projects';
import type { RecordCtx } from './records';

export const autoBillSchema = z.object({
  frequency: z.enum(['weekly', 'monthly', 'quarterly']).default('monthly'),
  grouping: z.enum(['task', 'person', 'detailed']).default('task'),
  rate: z.number().min(0).nullish(),
  forexPct: z.number().min(0).max(100).nullish(),
  /** finalize each run automatically (GST number + posting), or leave a draft to review (default) */
  autoIssue: z.boolean().default(false),
  /** currency to bill in (defaults to the project's); non-INR is treated as an export under LUT */
  currency: z.string().trim().length(3).toUpperCase().nullish(),
  /** also set the project's currency / rate / billing method so manual invoices match (default true) */
  alignProject: z.boolean().default(true),
});
export type AutoBillInput = z.infer<typeof autoBillSchema>;

const IST = 5.5 * 3_600_000;
const lastDayOfMonth = () => {
  const d = new Date(Date.now() + IST);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
};
const nextFriday = () => {
  const d = new Date(Date.now() + IST);
  const add = (5 - d.getUTCDay() + 7) % 7 || 7; // the coming Friday (never today)
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + add)).toISOString().slice(0, 10);
};

/** The project's auto-bill-time profile, if it has one. */
export async function getAutoBill(ctx: RecordCtx, projectId: string) {
  await projectAccess(ctx, projectId, 'view');
  const profiles = (await listRecurring(ctx)) as Record<string, any>[];
  const p = profiles.find((x) => x.project_id === projectId && x.kind === 'invoice' && x.template?.fromTime);
  if (!p) return { profile: null as null };
  return {
    profile: {
      id: p.id as string,
      frequency: p.frequency as string,
      status: p.status as string,
      nextDate: p.next_date as string,
      lastRunAt: p.last_run_at as string | null,
      lastDocId: p.last_doc_id as string | null,
      runs: p.runs as number,
      autoIssue: p.auto_issue as boolean,
      lastError: p.last_error as string | null,
      grouping: (p.template?.fromTime?.grouping ?? 'task') as string,
      rate: (p.template?.fromTime?.rate ?? null) as number | null,
      forexPct: (p.template?.fromTime?.forexPct ?? null) as number | null,
    },
  };
}

/** Create or update the project's auto-bill-time profile. */
export async function setupAutoBill(ctx: RecordCtx, projectId: string, input: AutoBillInput) {
  const { project } = await projectAccess(ctx, projectId, 'manage');
  if (!project.account_id) throw badRequest("Set the project's customer first (Edit details)");
  const currency = input.currency ?? String(project.currency ?? 'INR');

  if (input.alignProject) {
    // bill from time at a project rate, in the chosen currency; exports are zero-rated under LUT
    await ctx.tx.query(
      `update projects set currency = $3, billing_method = 'time_project_rate',
              project_rate = coalesce($4, project_rate),
              tax_rate = case when $5 then 0 else tax_rate end
        where tenant_id = $1 and id = $2`,
      [ctx.tenantId, projectId, currency, input.rate ?? null, currency !== 'INR'],
    );
    if (input.forexPct != null)
      await ctx.tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{forexPct}', to_jsonb($3::numeric)) where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, input.forexPct]);
  }

  const existing = (await getAutoBill(ctx, projectId)).profile;
  const startDate = input.frequency === 'weekly' ? nextFriday() : lastDayOfMonth();
  const template = { fromTime: { projectId, grouping: input.grouping, rate: input.rate ?? null, forexPct: input.forexPct ?? null } };
  const r = await saveRecurring(ctx, existing?.id ?? null, {
    name: `${project.name} — auto-bill time`.slice(0, 150),
    kind: 'invoice',
    template,
    frequency: input.frequency,
    every: 1,
    startDate,
    autoIssue: input.autoIssue,
  });
  if (!r) throw badRequest('Could not set up automated billing');
  await ctx.tx.query(`update recurring_profiles set project_id = $3, account_id = $4, deal_id = coalesce(deal_id, $5), status = 'active' where tenant_id = $1 and id = $2`, [ctx.tenantId, r.id, projectId, project.account_id, project.deal_id ?? null]);
  return { id: r.id };
}

export async function removeAutoBill(ctx: RecordCtx, projectId: string) {
  const existing = (await getAutoBill(ctx, projectId)).profile;
  if (existing) await ctx.tx.query(`delete from recurring_profiles where tenant_id = $1 and id = $2`, [ctx.tenantId, existing.id]);
  return { removed: !!existing };
}
