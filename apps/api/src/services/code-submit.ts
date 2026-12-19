/**
 * Submit-to-SanchalanOS code flow. Developers never push to GitHub directly: they submit their
 * changed files to SanchalanOS tied to a board item. SanchalanOS stores the submission (full audit),
 * AI-reviews it against the item's acceptance criteria, and — only after a reviewer with the
 * review.approve capability approves — applies it to GitHub via the GitHub App (branch + commit + PR,
 * optionally auto-merged per project). This keeps private repos private, needs no paid CI, and keeps
 * a who/what/when trail of every change.
 */
import type { TenantMeta } from '@synapse/shared';
import { z } from 'zod';
import type { Principal } from '../env';
import { badRequest, forbidden, notFound } from '../lib/errors';
import type { Tx } from '../lib/db';
import { type AiCtx, guardedChat } from './ai/features';
import { installationToken, repoGit } from './github-app';
import { assertCap, memberCaps, notify } from './projects';
import { evaluateGate, getGate } from './code-quality';

export type CodeCtx = AiCtx & { principal: Principal; meta: TenantMeta };
const sc = (ctx: CodeCtx, readOnly = false) => ({ tenantId: ctx.tenantId, userId: ctx.userId, requestId: ctx.requestId ?? null, readOnly });
const rc = (ctx: CodeCtx, tx: Tx) => ({ tx, meta: ctx.meta, principal: ctx.principal, tenantId: ctx.tenantId });

export const fileSchema = z.object({ path: z.string().trim().min(1).max(400).regex(/^[^\0]+$/).refine((p) => !p.includes('..') && !p.startsWith('/'), 'bad path'), content: z.string().max(600_000).optional(), r2Key: z.string().max(400).regex(/^code-stage\//).optional(), size: z.number().int().nonnegative().optional(), binary: z.boolean().optional(), deleted: z.boolean().optional() });
export const submitSchema = z.object({
  itemKey: z.string().trim().max(40).nullish(),
  repoId: z.string().uuid().nullish(),
  title: z.string().trim().min(1).max(300),
  message: z.string().trim().max(8000).nullish(),
  baseRef: z.string().trim().max(200).nullish(),
  branch: z.string().trim().max(200).regex(/^[A-Za-z0-9._/-]*$/).nullish(),
  baseSha: z.string().trim().max(60).nullish(),
  files: z.array(fileSchema).min(1).max(300),
});
export type SubmitInput = z.infer<typeof submitSchema>;

async function repoRow(tx: Tx, tenantId: string, projectId: string, repoId?: string | null) {
  const r = repoId
    ? await tx.one<{ id: string; repo: string; default_branch: string; installation_id: string | null }>(`select id, repo, default_branch, installation_id::text from project_repos where tenant_id = $1 and id = $2 and project_id = $3 and provider = 'github'`, [tenantId, repoId, projectId])
    : await tx.one<{ id: string; repo: string; default_branch: string; installation_id: string | null }>(`select id, repo, default_branch, installation_id::text from project_repos where tenant_id = $1 and project_id = $2 and provider = 'github' and installation_id is not null order by created_at limit 1`, [tenantId, projectId]);
  if (!r) throw badRequest('No GitHub repository is linked to this project through the app.');
  return r;
}

async function resolveItem(tx: Tx, tenantId: string, projectId: string, key?: string | null) {
  if (!key) return null;
  const m = /(\d+)\s*$/.exec(key);
  if (!m) return null;
  return tx.one<{ id: string; task_number: number; name: string; description: string | null; work_type: string }>(
    `select id, task_number, name, description, work_type from project_tasks where tenant_id = $1 and project_id = $2 and task_number = $3`,
    [tenantId, projectId, Number(m[1])],
  );
}

/** People who can approve a submission in this project (for notifications). */
async function approvers(tx: Tx, tenantId: string, projectId: string): Promise<string[]> {
  const rows = await tx.query<{ user_id: string }>(
    `select user_id from project_members where tenant_id = $1 and project_id = $2 and role = 'manager'`,
    [tenantId, projectId],
  );
  const owner = await tx.one<{ owner_id: string | null }>(`select owner_id from projects where tenant_id = $1 and id = $2`, [tenantId, projectId]);
  return [...new Set([...rows.map((r) => r.user_id), ...(owner?.owner_id ? [owner.owner_id] : [])])];
}

// ───────────────────────── submit + AI review ─────────────────────────

export async function submitChanges(ctx: CodeCtx, projectId: string, input: SubmitInput) {
  const total = input.files.reduce((n, f) => n + (f.content?.length ?? 0), 0);
  if (total > 4_000_000) throw badRequest('That submission is too large; split it into smaller changes.');

  const prep = await ctx.db.tx(sc(ctx, true), async (tx) => {
    await assertCap(rc(ctx, tx), projectId, 'code.submit');
    const repo = await repoRow(tx, ctx.tenantId, projectId, input.repoId);
    const item = await resolveItem(tx, ctx.tenantId, projectId, input.itemKey);
    const gate = await getGate(tx, ctx.tenantId, projectId);
    return { repo, item, standards: gate.standards ?? null };
  });
  // record the base commit this was built on, so apply can detect base drift
  let baseSha = input.baseSha ?? null;
  if (!baseSha && prep.repo.installation_id) {
    try { baseSha = await (await repoGit(ctx.env, prep.repo.installation_id)).headSha(prep.repo.repo, input.baseRef || prep.repo.default_branch); } catch { baseSha = null; }
  }

  // AI review against the item's acceptance criteria — enriched with the base ("before") version
  // of each changed file so the reviewer judges the diff, not just the new content.
  const changed: { path: string; deleted: boolean; preview: string | null; before?: string }[] = input.files.map((f) => ({ path: f.path, deleted: !!f.deleted, preview: f.deleted ? null : (f.content ?? '').slice(0, 6000) }));
  if (prep.repo.installation_id) {
    try {
      const git = await repoGit(ctx.env, prep.repo.installation_id);
      const ref = input.baseRef || prep.repo.default_branch;
      for (const f of changed.slice(0, 8)) {
        if (f.deleted) continue;
        const before = await git.file(prep.repo.repo, f.path, ref).catch(() => null);
        if (before != null) f.before = before.slice(0, 4000);
      }
    } catch { /* best effort — review still runs on the new content */ }
  }
  const sys =
    'You are a senior code reviewer for SanchalanOS. Review a developer submission against the board work item it implements. Judge correctness, whether it actually satisfies the acceptance criteria, obvious bugs, security issues, and missing pieces (tests, error handling). ' +
    'Return STRICT JSON only: {"verdict":"pass|changes|fail","score":0-100,"summary":string,"gaps":[{"severity":"low|medium|high|critical","note":string,"path":string|null}]}. ' +
    'Use "pass" only when it meets the item and has no significant gaps; "changes" when it needs fixes before merge; "fail" when it is off-track or unsafe. Be concrete so the developer can act. ' +
    'If codingStandards are given, enforce them and raise a gap for any violation.';
  const payload = {
    item: prep.item ? { key: input.itemKey, type: prep.item.work_type, title: prep.item.name, description: prep.item.description } : { note: 'No board item was linked to this submission.' },
    codingStandards: prep.standards,
    submission: { title: input.title, message: input.message, changedFiles: changed },
  };
  let review: { verdict: 'pass' | 'changes' | 'fail'; score?: number; summary?: string; gaps?: { severity: string; note: string; path?: string | null }[] };
  try {
    const res = await guardedChat(ctx, {
      task: 'sdlc_review',
      json: true,
      containsPii: false,
      maxTokens: 1600,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify(payload) }],
    });
    review = JSON.parse(res.text.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim());
  } catch {
    // if the reviewer is unavailable, don't block — mark for human review with a note
    review = { verdict: 'changes', summary: 'Automated review could not run; a human reviewer should check this submission.', gaps: [] };
  }
  const verdict = ['pass', 'changes', 'fail'].includes(review.verdict) ? review.verdict : 'changes';
  const status = verdict === 'pass' ? 'in_review' : 'changes_requested';

  const saved = await ctx.db.tx(sc(ctx), async (tx) => {
    const row = await tx.one<{ id: string }>(
      `insert into code_submissions (tenant_id, project_id, repo_id, item_id, user_id, title, message, base_ref, branch, files, status, ai_verdict, ai_review, base_sha)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) returning id`,
      [
        ctx.tenantId, projectId, prep.repo.id, prep.item?.id ?? null, ctx.userId, input.title.slice(0, 300), input.message ?? null,
        (input.baseRef || prep.repo.default_branch).slice(0, 200), input.branch || null, JSON.stringify(input.files), status, verdict, JSON.stringify(review), baseSha,
      ],
    );
    await tx.query(`insert into audit_logs (tenant_id, actor_id, action, object_key, record_id, changes) values ($1,$2,'code_submitted','code_submission',$3,$4)`, [ctx.tenantId, ctx.userId, row!.id, JSON.stringify({ project: projectId, item: input.itemKey ?? null, files: input.files.length, verdict })]);
    if (prep.item) await tx.query(`insert into project_task_history (tenant_id, project_id, task_id, actor_id, field, new_value) values ($1,$2,$3,$4,'code_submission',$5)`, [ctx.tenantId, projectId, prep.item.id, ctx.userId, verdict]).catch(() => {});
    // notify: on pass, the approvers; on gaps, the submitter already sees the result in the response
    if (status === 'in_review') {
      const who = await approvers(tx, ctx.tenantId, projectId);
      await notify(rc(ctx, tx), who, `Code ready to review: ${input.title}`, `/projects/${projectId}?tab=agent`, prep.item ? `For ${input.itemKey}` : null, 'watching');
    }
    return row!.id;
  });
  return { id: saved, status, verdict, review };
}

// ───────────────────────── list / get ─────────────────────────

export async function listSubmissions(ctx: CodeCtx, projectId: string, opts: { status?: string; itemId?: string } = {}) {
  return ctx.db.tx(sc(ctx, true), async (tx) => {
    await assertCap(rc(ctx, tx), projectId, 'item.comment').catch(() => {}); // any member can view; caps enforced on actions
    return tx.query(
      `select s.id, s.title, s.message, s.status, s.ai_verdict, s.base_ref, s.branch, s.pr_url, s.commit_sha, s.merged, s.created_at, s.reviewed_at, s.applied_at,
              s.item_id, t.task_number, t.name as item_name, u.full_name as submitter, (select full_name from users where tenant_id = s.tenant_id and id = s.reviewer_id) as reviewer,
              jsonb_array_length(s.files) as file_count
         from code_submissions s left join project_tasks t on t.tenant_id = s.tenant_id and t.id = s.item_id join users u on u.tenant_id = s.tenant_id and u.id = s.user_id
        where s.tenant_id = $1 and s.project_id = $2 ${opts.status ? 'and s.status = $3' : ''} order by s.created_at desc limit 100`,
      opts.status ? [ctx.tenantId, projectId, opts.status] : [ctx.tenantId, projectId],
    );
  });
}

export async function getSubmission(ctx: CodeCtx, projectId: string, id: string) {
  return ctx.db.tx(sc(ctx, true), async (tx) => {
    const s = await tx.one(
      `select s.*, u.full_name as submitter, t.task_number, t.name as item_name from code_submissions s join users u on u.tenant_id = s.tenant_id and u.id = s.user_id
         left join project_tasks t on t.tenant_id = s.tenant_id and t.id = s.item_id where s.tenant_id = $1 and s.project_id = $2 and s.id = $3`,
      [ctx.tenantId, projectId, id],
    );
    if (!s) throw notFound('Submission not found');
    return s;
  });
}

/** The reviewer's verdict for the agent to poll after submitting. */
export async function submissionStatus(ctx: CodeCtx, projectId: string, id: string) {
  const s = await getSubmission(ctx, projectId, id);
  return { id, status: s.status, aiVerdict: s.ai_verdict, aiReview: s.ai_review, reviewNote: s.review_note, prUrl: s.pr_url, merged: s.merged };
}

// ───────────────────────── review + apply ─────────────────────────

export const reviewSchema = z.object({ decision: z.enum(['approve', 'changes', 'reject']), note: z.string().trim().max(8000).nullish(), autoMerge: z.boolean().nullish(), force: z.boolean().nullish() });

export async function reviewSubmission(ctx: CodeCtx, projectId: string, id: string, input: z.infer<typeof reviewSchema>) {
  const sub = await ctx.db.tx(sc(ctx, true), async (tx) => {
    await assertCap(rc(ctx, tx), projectId, 'review.approve');
    const s = await tx.one<{ id: string; status: string; title: string; message: string | null; base_ref: string; branch: string | null; files: { path: string; content?: string; r2Key?: string; deleted?: boolean }[]; repo_id: string | null; item_id: string | null; user_id: string; ai_verdict: string | null; ai_review: { score?: number; gaps?: { severity?: string }[] } | null; base_sha: string | null }>(
      `select id, status, title, message, base_ref, branch, files, repo_id::text, item_id::text, user_id::text, ai_verdict, ai_review, base_sha from code_submissions where tenant_id = $1 and project_id = $2 and id = $3 for update`,
      [ctx.tenantId, projectId, id],
    );
    if (!s) throw notFound('Submission not found');
    if (!['in_review', 'changes_requested'].includes(s.status)) throw badRequest(`This submission is already ${s.status}.`);
    return s;
  });

  if (input.decision !== 'approve') {
    const status = input.decision === 'reject' ? 'rejected' : 'changes_requested';
    await ctx.db.tx(sc(ctx), async (tx) => {
      await tx.query(`update code_submissions set status = $4, reviewer_id = $5, review_note = $6, reviewed_at = now() where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id, status, ctx.userId, input.note ?? null]);
      await tx.query(`insert into audit_logs (tenant_id, actor_id, action, object_key, record_id, changes) values ($1,$2,'code_review','code_submission',$3,$4)`, [ctx.tenantId, ctx.userId, id, JSON.stringify({ decision: input.decision })]);
      await notify(rc(ctx, tx), [sub.user_id], status === 'rejected' ? `Submission rejected: ${sub.title}` : `Changes requested: ${sub.title}`, `/projects/${projectId}?tab=agent`, input.note ?? null, 'assigned');
    });
    return { id, status };
  }

  // approve → the quality gate must pass (unless a reviewer explicitly overrides)
  const gate = await ctx.db.tx(sc(ctx, true), (tx) => evaluateGate(tx, ctx.tenantId, projectId, { ai_verdict: sub.ai_verdict, ai_review: sub.ai_review }));
  if (!gate.pass && !input.force) throw badRequest(`Quality gate not met: ${gate.reasons.join(' ')} Fix these, or re-approve with override.`);
  // approve → apply to GitHub
  const repo = await ctx.db.tx(sc(ctx, true), (tx) => repoRow(tx, ctx.tenantId, projectId, sub.repo_id));
  if (!repo.installation_id) throw badRequest('Link the repository through the GitHub App before approving.');
  const autoMerge = input.autoMerge ?? (await ctx.db.tx(sc(ctx, true), (tx) => tx.one<{ on: boolean | null }>(`select (custom->>'codeAutoMerge')::boolean as on from projects where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId])))?.on ?? false;
  const itemKey = sub.item_id ? await ctx.db.tx(sc(ctx, true), (tx) => tx.one<{ n: number }>(`select task_number as n from project_tasks where tenant_id = $1 and id = $2`, [ctx.tenantId, sub.item_id])) : null;

  let prUrl: string | null = null;
  let commitSha: string | null = null;
  let merged = false;
  try {
    const git = await repoGit(ctx.env, repo.installation_id);
    const baseSha = await git.headSha(repo.repo, sub.base_ref);
    // base drift: the branch moved since submission. Rebase cleanly where possible — only files that
    // were ALSO changed upstream are real conflicts; everything else re-applies onto the new head.
    if (sub.base_sha && sub.base_sha !== baseSha && !input.force) {
      const conflicts: string[] = [];
      for (const f of sub.files.slice(0, 100)) {
        const [atSub, atNew] = await Promise.all([
          git.file(repo.repo, f.path, sub.base_sha!).catch(() => null),
          git.file(repo.repo, f.path, baseSha).catch(() => null),
        ]);
        if (atSub !== atNew) conflicts.push(f.path);
      }
      if (conflicts.length) {
        const note = `${sub.base_ref} moved since submission and these files changed upstream — rebase and resubmit, or approve with override: ${conflicts.slice(0, 20).join(', ')}${conflicts.length > 20 ? ` (+${conflicts.length - 20} more)` : ''}.`;
        await ctx.db.tx(sc(ctx), async (tx) => {
          await tx.query(`update code_submissions set status = 'changes_requested', reviewer_id = $4, review_note = $5, reviewed_at = now() where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id, ctx.userId, note]);
          await notify(rc(ctx, tx), [sub.user_id], `Merge conflict: ${sub.title}`, `/projects/${projectId}?tab=agent`, note, 'assigned');
        });
        return { id, status: 'changes_requested' as const, conflicts };
      }
      // no upstream change to any submitted file → safe to rebase onto the new head
    }
    const baseTree = await git.treeShaOf(repo.repo, baseSha);
    // build tree entries: a deletion, inline text, or an R2-staged (possibly binary) blob
    const entries: { path: string; mode: string; type: 'blob'; sha?: string | null; content?: string }[] = [];
    const stagedKeys: string[] = [];
    for (const f of sub.files) {
      if (f.deleted) { entries.push({ path: f.path, mode: '100644', type: 'blob', sha: null }); continue; }
      if (f.r2Key && ctx.env.FILES) {
        stagedKeys.push(f.r2Key);
        const obj = await ctx.env.FILES.get(f.r2Key);
        if (!obj) throw badRequest(`An uploaded file is no longer available: ${f.path}. Re-upload and resubmit.`);
        const buf = new Uint8Array(await obj.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]!);
        const sha = await git.blob(repo.repo, btoa(bin), 'base64');
        entries.push({ path: f.path, mode: '100644', type: 'blob', sha });
      } else {
        entries.push({ path: f.path, mode: '100644', type: 'blob', content: f.content ?? '' });
      }
    }
    const tree = await git.mkTree(repo.repo, baseTree, entries);
    const submitter = await ctx.db.tx(sc(ctx, true), (tx) => tx.one<{ full_name: string }>(`select full_name from users where tenant_id = $1 and id = $2`, [ctx.tenantId, sub.user_id]));
    const message = `${sub.title}\n\n${sub.message ?? ''}\n\n${itemKey ? `Item: #${itemKey.n}\n` : ''}Submitted-by: ${submitter?.full_name ?? 'developer'}\nReviewed-by: ${ctx.principal.user.fullName ?? 'reviewer'}\nApplied via SanchalanOS`.trim();
    commitSha = await git.commit(repo.repo, message, tree, [baseSha]);
    if (stagedKeys.length && ctx.env.FILES) await Promise.all(stagedKeys.map((k) => ctx.env.FILES!.delete(k).catch(() => undefined)));
    let branch = (sub.branch || `sanchalan/sub-${id.slice(0, 8)}`).replace(/[^A-Za-z0-9._/-]/g, '-');
    try { await git.newBranch(repo.repo, branch, commitSha); } catch { branch = `${branch}-${Date.now().toString(36)}`; await git.newBranch(repo.repo, branch, commitSha); }
    let prBody = `${sub.message ?? ''}\n\nReviewed and applied through SanchalanOS.`;
    try {
      const gen = await guardedChat(ctx, {
        task: 'sdlc_document',
        containsPii: false,
        maxTokens: 500,
        messages: [
          { role: 'system', content: 'Write a concise GitHub pull-request description in markdown: a one-line summary, a "## What changed" bullet list, and a "## Why" line. No preamble, no code fences around the whole thing.' },
          { role: 'user', content: JSON.stringify({ title: sub.title, message: sub.message, item: itemKey ? `#${itemKey.n}` : null, files: sub.files.map((f) => ({ path: f.path, deleted: !!f.deleted })) }) },
        ],
      });
      if (gen.text.trim()) prBody = `${gen.text.trim()}\n\n---\n_Reviewed and applied through SanchalanOS._`;
    } catch { /* keep the plain body */ }
    const pr = await git.openPr(repo.repo, sub.title, branch, sub.base_ref, prBody);
    prUrl = pr.html_url;
    if (autoMerge) { try { const m = await git.mergePr(repo.repo, pr.number); merged = !!m.merged; } catch { merged = false; } }
  } catch (e) {
    await ctx.db.tx(sc(ctx), (tx) => tx.query(`update code_submissions set status = 'failed', reviewer_id = $4, review_note = $5, error = $6, reviewed_at = now() where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id, ctx.userId, input.note ?? null, (e as Error).message.slice(0, 500)]));
    throw badRequest(`Approved, but applying to GitHub failed: ${(e as Error).message.slice(0, 200)}`);
  }

  await ctx.db.tx(sc(ctx), async (tx) => {
    await tx.query(`update code_submissions set status = 'applied', reviewer_id = $4, review_note = $5, pr_url = $6, commit_sha = $7, merged = $8, reviewed_at = now(), applied_at = now() where tenant_id = $1 and project_id = $2 and id = $3`, [ctx.tenantId, projectId, id, ctx.userId, input.note ?? null, prUrl, commitSha, merged]);
    await tx.query(`insert into audit_logs (tenant_id, actor_id, action, object_key, record_id, changes) values ($1,$2,'code_pushed','code_submission',$3,$4)`, [ctx.tenantId, ctx.userId, id, JSON.stringify({ prUrl, commitSha, merged })]);
    if (!gate.pass) await tx.query(`insert into audit_logs (tenant_id, actor_id, action, object_key, record_id, changes) values ($1,$2,'code_gate_overridden','code_submission',$3,$4)`, [ctx.tenantId, ctx.userId, id, JSON.stringify({ reasons: gate.reasons })]);
    await notify(rc(ctx, tx), [sub.user_id], `Your change was ${merged ? 'merged' : 'approved (PR opened)'}: ${sub.title}`, prUrl ?? `/projects/${projectId}?tab=agent`, null, 'assigned');
  });
  return { id, status: 'applied', prUrl, commitSha, merged };
}

/** Gate: the caller may read this project's code (repo.download; managers/owner bypass). */
export async function assertRepoView(ctx: CodeCtx, projectId: string) {
  await ctx.db.tx(sc(ctx, true), (tx) => assertCap(rc(ctx, tx), projectId, 'repo.download'));
}

/** Stage a (possibly binary/large) file to R2 for inclusion in a submission. Returns an opaque key. */
export async function stageUpload(ctx: CodeCtx, projectId: string, filename: string, body: ReadableStream | ArrayBuffer, size: number) {
  await ctx.db.tx(sc(ctx, true), (tx) => assertCap(rc(ctx, tx), projectId, 'code.submit'));
  if (!ctx.env.FILES) throw badRequest('File storage (R2) is not configured for this environment.');
  if (size > 25 * 1024 * 1024) throw badRequest('File too large — the limit is 25 MB per file.');
  const safe = (filename || 'upload.bin').replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80) || 'upload.bin';
  const r2Key = `code-stage/${ctx.tenantId}/${projectId}/${crypto.randomUUID()}-${safe}`;
  await ctx.env.FILES.put(r2Key, body);
  return { r2Key, size };
}

/** Ask the AI to revise a changes-requested submission to address its review gaps, then re-submit it. */
export async function autoFix(ctx: CodeCtx, projectId: string, submissionId: string) {
  const sub = await ctx.db.tx(sc(ctx, true), async (tx) => {
    await assertCap(rc(ctx, tx), projectId, 'code.submit');
    const row = await tx.one<{ id: string; status: string; title: string; base_ref: string; files: { path: string; content?: string; deleted?: boolean }[]; item_id: string | null; ai_review: { summary?: string; gaps?: { severity?: string; note?: string; path?: string }[] } | null }>(
      `select id, status, title, base_ref, files, item_id::text, ai_review from code_submissions where tenant_id = $1 and project_id = $2 and id = $3`,
      [ctx.tenantId, projectId, submissionId],
    );
    if (!row) throw notFound('Submission not found');
    if (row.status !== 'changes_requested') throw badRequest('Auto-fix is only for submissions with changes requested.');
    const item = row.item_id ? await tx.one<{ task_number: number; name: string; description: string | null }>(`select task_number, name, description from project_tasks where tenant_id = $1 and id = $2`, [ctx.tenantId, row.item_id]) : null;
    return { row, item };
  });

  const gaps = [sub.row.ai_review?.summary, ...(sub.row.ai_review?.gaps ?? []).map((g) => `[${g.severity}] ${g.note}${g.path ? ` (${g.path})` : ''}`)].filter(Boolean).join('\n');
  const current = sub.row.files.filter((f) => !f.deleted).map((f) => ({ path: f.path, content: (f.content ?? '').slice(0, 8000) }));
  const sys =
    'You are fixing a code submission to resolve the reviewer\'s gaps. You are given the item it implements, the review gaps, and the current full contents of the submitted files. ' +
    'Return STRICT JSON only: {"files":[{"path":string,"content":string}|{"path":string,"deleted":true}]} — include ONLY files you change, with their COMPLETE new contents. Do not add explanations.';
  let revised: { files: { path: string; content?: string; deleted?: boolean }[] };
  try {
    const res = await guardedChat(ctx, { task: 'agent', json: true, containsPii: false, maxTokens: 4000, messages: [{ role: 'system', content: sys }, { role: 'user', content: JSON.stringify({ item: sub.item ? { key: `#${sub.item.task_number}`, title: sub.item.name, description: sub.item.description } : null, gaps, files: current }) }] });
    revised = JSON.parse(res.text.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim());
  } catch (e) {
    throw badRequest(`Auto-fix could not produce a revision (${(e as Error).message.slice(0, 160)}).`);
  }
  if (!Array.isArray(revised.files) || !revised.files.length) throw badRequest('Auto-fix returned no changes.');

  // merge the revisions over the original submission's files
  const byPath = new Map(sub.row.files.map((f) => [f.path, { ...f }] as const));
  for (const r of revised.files) {
    if (!r.path) continue;
    if (r.deleted) byPath.set(r.path, { path: r.path, deleted: true });
    else byPath.set(r.path, { path: r.path, content: r.content ?? '' });
  }
  const files = [...byPath.values()];
  const itemKey = sub.item ? `#${sub.item.task_number}` : null;
  return submitChanges(ctx, projectId, { itemKey, title: `Auto-fix: ${sub.row.title}`.slice(0, 300), message: `Automated fix addressing the review gaps of submission ${submissionId}.`, baseRef: sub.row.base_ref, files } as SubmitInput);
}

export async function setAutoMerge(ctx: CodeCtx, projectId: string, enabled: boolean) {
  await ctx.db.tx(sc(ctx), async (tx) => {
    await assertCap(rc(ctx, tx), projectId, 'review.approve');
    await tx.query(`update projects set custom = jsonb_set(coalesce(custom, '{}'::jsonb), '{codeAutoMerge}', to_jsonb($3::boolean)), updated_at = now() where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId, enabled]);
  });
  return { enabled };
}

/** Whether auto-merge is on for the project (for the UI). */
export async function codeSettings(ctx: CodeCtx, projectId: string) {
  const r = await ctx.db.tx(sc(ctx, true), (tx) => tx.one<{ on: boolean | null }>(`select (custom->>'codeAutoMerge')::boolean as on from projects where tenant_id = $1 and id = $2`, [ctx.tenantId, projectId]));
  const caps = await ctx.db.tx(sc(ctx, true), (tx) => memberCaps(rc(ctx, tx), projectId));
  return { autoMerge: !!r?.on, canApprove: caps.has('review.approve'), canSubmit: caps.has('code.submit') };
}
