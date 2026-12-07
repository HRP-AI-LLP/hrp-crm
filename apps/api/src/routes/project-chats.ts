/** WhatsApp chats on projects: link, import, read with AI, turn suggestions into work. */
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { notFound } from '../lib/errors';
import { scope } from '../middleware';
import * as pc from '../services/project-chats';
import * as pd from '../services/project-docs';
import * as pq from '../services/project-queries';
import { enqueue } from '../services/jobs';
import { safeCtx } from './public';
import type { RecordCtx } from '../services/records';

const uuid = z.string().uuid();
function rctx(c: { var: AppEnv['Variables'] }, tx: RecordCtx['tx']): RecordCtx {
  return { tx, meta: c.var.meta, principal: c.var.principal, tenantId: c.var.tenant.id };
}
const id = (c: { req: { param: (k: string) => string } }, k = 'id') => {
  const v = c.req.param(k);
  if (!uuid.safeParse(v).success) throw notFound();
  return v;
};

export const projectChatRoutes = new Hono<AppEnv>()
  /* ───── client documents ───── */
  .get('/projects/:id/client-docs', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => pd.listDocs(rctx(c, tx), c.env, id(c)))))
  .post('/projects/:id/client-docs', async (c) => {
    const q = pd.uploadSchema.parse(c.req.query());
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    pd.assertUpload(bytes.length);
    const r = await c.var.db.tx(scope(c), (tx) => pd.uploadDoc(rctx(c, tx), c.env, id(c), q, bytes));
    await enqueue(c.env, safeCtx(c), [{ type: 'projectdoc.read', tenantId: c.var.tenant.id, projectId: id(c), userId: c.var.principal.user.id }]);
    return c.json(r, 201);
  })
  // a file over the R2 limit goes straight to the workspace's connected Google Drive from the browser
  .post('/projects/:id/client-docs/drive-start', async (c) => {
    const b = z.object({ name: z.string().trim().min(1).max(255), mime: z.string().trim().max(120).default('application/octet-stream'), size: z.number().int().positive() }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pd.clientDocDriveStart(rctx(c, tx), c.env, id(c), { name: b.name, mime: b.mime, size: b.size, origin: c.req.header('origin') ?? null })));
  })
  .post('/projects/:id/client-docs/drive-complete', async (c) => {
    const q = pd.uploadSchema.parse(c.req.query());
    const b = z.object({ driveFileId: z.string().trim().min(5).max(200), mime: z.string().trim().max(120).default('application/octet-stream'), size: z.number().int().nonnegative().default(0) }).parse(await c.req.json());
    const r = await c.var.db.tx(scope(c), (tx) => pd.completeClientDocDrive(rctx(c, tx), c.env, id(c), { ...q, driveFileId: b.driveFileId, mime: b.mime, size: b.size }));
    await enqueue(c.env, safeCtx(c), [{ type: 'projectdoc.read', tenantId: c.var.tenant.id, projectId: id(c), userId: c.var.principal.user.id }]);
    return c.json(r, 201);
  })
  .patch('/projects/:id/client-docs/:did', async (c) => {
    const b = pd.updateSchema.parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pd.updateDoc(rctx(c, tx), id(c), id(c, 'did'), b)));
  })
  .delete('/projects/:id/client-docs/:did', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => pd.deleteDoc(rctx(c, tx), c.env, id(c), id(c, 'did')))))
  .post('/projects/:id/client-docs/:did/read', async (c) => {
    await c.var.db.tx(scope(c), (tx) => pd.rereadDoc(rctx(c, tx), id(c), id(c, 'did')));
    await enqueue(c.env, safeCtx(c), [{ type: 'projectdoc.read', tenantId: c.var.tenant.id, projectId: id(c), userId: c.var.principal.user.id }]);
    return c.json({ ok: true });
  })
  /* ───── client queries / feedback (answered by staff; raised in the portal) ───── */
  .get('/projects/:id/client-queries', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => pq.listQueries(rctx(c, tx), id(c)))))
  .post('/projects/:id/client-queries/:qid/answer', async (c) => {
    const b = pq.answerSchema.parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pq.answerQuery(rctx(c, tx), id(c), id(c, 'qid'), b.answer)));
  })
  .patch('/projects/:id/client-queries/:qid/status', async (c) => {
    const b = pq.statusSchema.parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pq.setQueryStatus(rctx(c, tx), id(c), id(c, 'qid'), b.status)));
  })
  .get('/projects/:id/chats', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => pc.listChats(rctx(c, tx), id(c)))))
  .get('/projects/:id/chats/choices', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => pc.chatChoices(rctx(c, tx), id(c)))))
  .post('/projects/:id/chats', async (c) => {
    const b = pc.linkSchema.parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pc.linkChat(rctx(c, tx), id(c), b)), 201);
  })
  .post('/projects/:id/chats/import', async (c) => {
    const b = pc.importSchema.parse(await c.req.json());
    const r = await c.var.db.tx(scope(c), (tx) => pc.importExport(rctx(c, tx), id(c), b));
    if (r.added) await pc.flagPending(c.env);
    return c.json(r);
  })
  .get('/projects/:id/chats/:cid/media-names', async (c) => c.json({ names: await c.var.db.tx(scope(c, true), (tx) => pc.knownMedia(rctx(c, tx), id(c), id(c, 'cid'))) }))
  .post('/projects/:id/chats/group', async (c) => {
    const b = z.object({ channelAccountId: uuid, subject: z.string().trim().min(1).max(128), description: z.string().max(2048).nullish(), mode: z.enum(['suggest', 'auto', 'off']).optional() }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pc.createProjectGroup(rctx(c, tx), c.env, id(c), b)), 201);
  })
  .post('/projects/:id/chats/groups/:gid/invite', async (c) => {
    const b = z.object({ reset: z.boolean().default(false) }).parse(await c.req.json().catch(() => ({})));
    return c.json(
      await c.var.db.tx(scope(c), async (tx) => {
        const ctx = rctx(c, tx);
        await pc.listChats(ctx, id(c)); // project access
        return pc.refreshInvite(ctx, c.env, id(c, 'gid'), b.reset);
      }),
    );
  })
  .patch('/projects/:id/chats/:cid', async (c) => {
    const b = z.object({ title: z.string().trim().min(1).max(200).optional(), mode: z.enum(['suggest', 'auto', 'off']).optional() }).parse(await c.req.json());
    return c.json(await c.var.db.tx(scope(c), (tx) => pc.updateChat(rctx(c, tx), id(c), id(c, 'cid'), b)));
  })
  .delete('/projects/:id/chats/:cid', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => pc.unlinkChat(rctx(c, tx), id(c), id(c, 'cid')))))
  .get('/projects/:id/chats/:cid/messages', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => pc.chatMessages(rctx(c, tx), id(c), id(c, 'cid'), c.req.query('before') || null, c.env))))
  .post('/projects/:id/chats/:cid/analyse', async (c) => {
    const who = await c.var.db.tx(scope(c, true), (tx) => pc.analyseNow(c.env, c.var.db, rctx(c, tx), id(c), id(c, 'cid')));
    return c.json(await pc.analyseChat(c.env, c.var.db, who.tenantId, id(c, 'cid'), who.userId));
  })
  .get('/projects/:id/chat-proposals/:pid', async (c) => c.json(await c.var.db.tx(scope(c, true), (tx) => pc.proposalDetail(rctx(c, tx), c.env, id(c), id(c, 'pid')))))
  .post('/projects/:id/chat-proposals/:pid/accept', async (c) => {
    const b = pc.acceptSchema.parse(await c.req.json().catch(() => ({})));
    return c.json(await c.var.db.tx(scope(c), (tx) => pc.acceptProposal(rctx(c, tx), c.env, id(c), id(c, 'pid'), b)));
  })
  .post('/projects/:id/chat-proposals/:pid/dismiss', async (c) => c.json(await c.var.db.tx(scope(c), (tx) => pc.dismissProposal(rctx(c, tx), id(c), id(c, 'pid')))));
