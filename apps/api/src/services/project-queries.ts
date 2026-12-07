/**
 * Staff side of the client query/feedback channel (project_queries). Clients raise queries, feedback
 * and support requests from the portal (see portal-projects.ts); staff read and answer them here. The
 * client sees the answer in the portal.
 */
import { z } from 'zod';
import { badRequest, notFound } from '../lib/errors';
import type { RecordCtx } from './records';
import { projectAccess } from './projects';

export const answerSchema = z.object({ answer: z.string().trim().min(1).max(8000) });
export const statusSchema = z.object({ status: z.enum(['open', 'answered', 'closed']) });

/** Every query/feedback item raised on the project, with who raised it and any staff answer. */
export async function listQueries(ctx: RecordCtx, projectId: string) {
  const { level } = await projectAccess(ctx, projectId, 'view');
  const items = await ctx.tx.query<Record<string, unknown>>(
    `select q.id, q.kind, q.subject, q.body, q.rating, q.status, q.answer, q.answered_at, q.created_at,
            pu.full_name as raised_by, pu.email as raised_by_email, u.full_name as answered_by
       from project_queries q
       left join portal_users pu on pu.tenant_id = q.tenant_id and pu.id = q.portal_user_id
       left join users u on u.tenant_id = q.tenant_id and u.id = q.answered_by
      where q.tenant_id = $1 and q.project_id = $2 order by q.created_at desc`,
    [ctx.tenantId, projectId],
  );
  return { items, canAnswer: level !== 'view' };
}

/** Staff answers a client query; marks it answered. */
export async function answerQuery(ctx: RecordCtx, projectId: string, queryId: string, answer: string) {
  await projectAccess(ctx, projectId, 'member');
  const text = answer.trim();
  if (!text) throw badRequest('An answer is required');
  const r = await ctx.tx.one<{ id: string }>(
    `update project_queries set answer = $4, answered_by = app.current_user_id(), answered_at = now(), status = 'answered', updated_at = now()
      where tenant_id = $1 and id = $3 and project_id = $2 returning id`,
    [ctx.tenantId, projectId, queryId, text.slice(0, 8000)],
  );
  if (!r) throw notFound('Query not found');
  return { ok: true };
}

/** Staff changes a query's status (e.g. close it out). */
export async function setQueryStatus(ctx: RecordCtx, projectId: string, queryId: string, status: string) {
  await projectAccess(ctx, projectId, 'member');
  const r = await ctx.tx.one<{ id: string }>(
    `update project_queries set status = $4, updated_at = now() where tenant_id = $1 and id = $3 and project_id = $2 returning id`,
    [ctx.tenantId, projectId, queryId, status],
  );
  if (!r) throw notFound('Query not found');
  return { ok: true };
}
