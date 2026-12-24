/**
 * Customer-portal project workspace (read side).
 *
 * Gives a client (external portal user) a read view of a CLIENT project's work: tasks, boards,
 * backlog & sprints, epics, queries, releases, Gantt, milestones, time and the team. Every call goes
 * through portalProjectAccess first, which checks the portal user has a role on the project AND that
 * the project is a client project of their own account. No money (rates, costs, amounts) is ever
 * returned here — billing stays in the invoices view.
 */
import type { Tx } from '../lib/db';
import { badRequest, notFound } from '../lib/errors';
import { logClientActivity, portalProjectAccess, type PortalPrincipal } from './portal';

/** Resolve staff user ids to display names (never emails) for assignee / reporter columns. */
async function nameMap(tx: Tx, tenantId: string, ids: (string | null | undefined)[]): Promise<Record<string, string>> {
  const uniq = [...new Set(ids.filter((x): x is string => !!x))];
  if (!uniq.length) return {};
  const rows = await tx.query<{ id: string; full_name: string | null }>(`select id, full_name from users where tenant_id = $1 and id = any($2::uuid[])`, [tenantId, uniq]);
  const m: Record<string, string> = {};
  for (const r of rows) m[r.id] = r.full_name ?? '—';
  return m;
}

/** Project header + the caller's role. */
export async function portalProjectOne(tx: Tx, p: PortalPrincipal, projectId: string) {
  const { role } = await portalProjectAccess(tx, p, projectId);
  const pr = await tx.one<Record<string, unknown>>(
    `select id, name, project_code, work_key, status, start_date, end_date, description from projects where tenant_id = $1 and id = $2`,
    [p.tenantId, projectId],
  );
  return { ...pr, role };
}

type TaskRow = {
  id: string;
  task_number: number;
  work_type: string;
  name: string;
  status: string;
  state: string | null;
  priority: string;
  assignees: string[];
  start_date: string | null;
  due_date: string | null;
  progress: number;
  story_points: number | null;
  sprint_id: string | null;
  epic_id: string | null;
  release_id: string | null;
  milestone_id: string | null;
  parent_id: string | null;
  updated_at: string;
};

async function tasksOf(tx: Tx, tenantId: string, projectId: string, where = '', params: unknown[] = []): Promise<(Omit<TaskRow, 'assignees'> & { assignees: string[]; assigneeNames: string[] })[]> {
  const rows = await tx.query<TaskRow>(
    `select id, task_number, work_type, name, status, state, priority, assignees, start_date, due_date, progress, story_points::float8 as story_points, sprint_id, epic_id, release_id, milestone_id, parent_id, updated_at
       from project_tasks where tenant_id = $1 and project_id = $2 ${where} order by backlog_rank, task_number`,
    [tenantId, projectId, ...params],
  );
  const nm = await nameMap(tx, tenantId, rows.flatMap((r) => r.assignees ?? []));
  return rows.map((r) => ({ ...r, assigneeNames: (r.assignees ?? []).map((a) => nm[a] ?? '—') }));
}

/** All work items (the Tasks module). */
export async function portalTasks(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  return { items: await tasksOf(tx, p.tenantId, projectId) };
}

/** Boards (column defs) + every work item, so the client can see the kanban. */
export async function portalBoards(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const boards = await tx.query<{ id: string; name: string; kind: string; columns: unknown; swimlane: string; card_fields: string[]; position: number }>(
    `select id, name, kind, columns, swimlane, card_fields, position from project_boards where tenant_id = $1 and project_id = $2 order by position, name`,
    [p.tenantId, projectId],
  );
  return { boards, items: await tasksOf(tx, p.tenantId, projectId) };
}

/** Backlog & sprints: the sprints, their items, and the unscheduled backlog. */
export async function portalSprints(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const sprints = await tx.query<Record<string, unknown>>(
    `select id, name, goal, start_date, end_date, status, capacity_points::float8 as capacity_points, committed_points::float8 as committed_points, completed_points::float8 as completed_points
       from project_sprints where tenant_id = $1 and project_id = $2 order by case status when 'active' then 0 when 'planned' then 1 else 2 end, start_date desc`,
    [p.tenantId, projectId],
  );
  const items = await tasksOf(tx, p.tenantId, projectId, `and work_type <> 'epic'`);
  return { sprints, items };
}

/** Epics with child roll-up (count + done). */
export async function portalEpics(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const rows = await tx.query<Record<string, unknown>>(
    `select e.id, e.task_number, e.name, e.status, e.state, e.progress, e.due_date,
            (select count(*) from project_tasks c where c.tenant_id = e.tenant_id and c.epic_id = e.id) as child_count,
            (select count(*) from project_tasks c where c.tenant_id = e.tenant_id and c.epic_id = e.id and c.status = 'done') as child_done
       from project_tasks e where e.tenant_id = $1 and e.project_id = $2 and e.work_type = 'epic' order by e.backlog_rank, e.task_number`,
    [p.tenantId, projectId],
  );
  return { items: rows };
}

/** Milestones (no amounts/invoices — those are financial). */
export async function portalMilestones(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const items = await tx.query<Record<string, unknown>>(
    `select m.id, m.name, m.start_date, m.due_date, m.status, m.completed_at,
            (select count(*) from project_tasks t where t.tenant_id = m.tenant_id and t.milestone_id = m.id) as task_count,
            (select count(*) from project_tasks t where t.tenant_id = m.tenant_id and t.milestone_id = m.id and t.status = 'done') as task_done
       from project_milestones m where m.tenant_id = $1 and m.project_id = $2 order by m.position, m.due_date nulls last`,
    [p.tenantId, projectId],
  );
  return { items };
}

/** Releases + how many work items are tagged to each, with any downloadable artifacts (channel files). */
export async function portalReleases(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const items = await tx.query<Record<string, unknown>>(
    `select r.id, r.name, r.version, r.target_date, r.status, r.released_at, r.notes,
            (select count(*) from project_tasks t where t.tenant_id = r.tenant_id and t.release_id = r.id) as item_count
       from project_releases r where r.tenant_id = $1 and r.project_id = $2 order by coalesce(r.released_at, r.target_date) desc nulls last, r.created_at desc`,
    [p.tenantId, projectId],
  );
  // delivery channels per release: a link (deploy URL, Drive/store link) and/or downloadable files
  const chans = await tx.query<{ id: string; release_id: string; platform: string; method: string; target: string | null; url: string | null; build_ref: string | null; notes: string | null; file_ids: string[] }>(
    `select id, release_id, platform, method, target, url, build_ref, notes, file_ids
       from project_release_channels where tenant_id = $1 and project_id = $2 and status in ('in_progress', 'in_review', 'done')
      order by created_at`,
    [p.tenantId, projectId],
  );
  const fileIds = [...new Set(chans.flatMap((c) => c.file_ids ?? []))];
  const fmap: Record<string, { id: string; name: string; content_type: string; size: number }> = {};
  if (fileIds.length) {
    const files = await tx.query<{ id: string; name: string; content_type: string; size: number }>(
      `select id, name, content_type, size_bytes::float8 as size from files where tenant_id = $1 and id = any($2::uuid[]) and deleted_at is null`,
      [p.tenantId, fileIds],
    );
    for (const f of files) fmap[f.id] = f;
  }
  const channels: Record<string, unknown[]> = {};
  for (const ch of chans) {
    (channels[ch.release_id] ??= []).push({
      id: ch.id, platform: ch.platform, method: ch.method, target: ch.target, url: ch.url, build_ref: ch.build_ref, notes: ch.notes,
      files: (ch.file_ids ?? []).map((fid) => fmap[fid]).filter(Boolean),
    });
  }
  return { items: items.map((r) => ({ ...r, channels: channels[r.id as string] ?? [] })) };
}

/** Gantt: scheduled work items (those with both start and due dates) + epics for grouping. */
export async function portalGantt(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const items = await tasksOf(tx, p.tenantId, projectId, `and start_date is not null and due_date is not null`);
  return { items };
}

/** Time logged on the project — hours only, never rates or cost. */
export async function portalTime(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const rows = await tx.query<Record<string, unknown>>(
    `select te.id, te.work_date, te.minutes, te.notes, te.billable, u.full_name as person, t.name as task, t.task_number
       from time_entries te
       join users u on u.tenant_id = te.tenant_id and u.id = te.user_id
       left join project_tasks t on t.tenant_id = te.tenant_id and t.id = te.task_id
      where te.tenant_id = $1 and te.project_id = $2 and te.status in ('submitted', 'approved', 'invoiced')
      order by te.work_date desc, te.created_at desc limit 500`,
    [p.tenantId, projectId],
  );
  const totalMinutes = rows.reduce((s, r) => s + Number(r.minutes ?? 0), 0);
  return { items: rows, totalHours: Math.round((totalMinutes / 60) * 10) / 10 };
}

/** The project team: staff members (name + role) and the client members, no rates. */
export async function portalTeam(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const staff = await tx.query<{ full_name: string | null; role: string }>(
    `select u.full_name, m.role from project_members m join users u on u.tenant_id = m.tenant_id and u.id = m.user_id
      where m.tenant_id = $1 and m.project_id = $2 order by m.role, u.full_name`,
    [p.tenantId, projectId],
  );
  const clients = await tx.query<{ full_name: string | null; email: string; role: string }>(
    `select u.full_name, u.email, m.role from portal_project_members m join portal_users u on u.tenant_id = m.tenant_id and u.id = m.portal_user_id
      where m.tenant_id = $1 and m.project_id = $2 order by u.full_name nulls last, u.email`,
    [p.tenantId, projectId],
  );
  return { staff, clients };
}

/**
 * Queries / feedback the client raised on this project, with the staff answer if one has been given.
 * This is the client-facing Q&A channel (project_queries) — not the staff "saved views" feature.
 */
export async function portalQueries(tx: Tx, p: PortalPrincipal, projectId: string) {
  const { level } = await portalProjectAccess(tx, p, projectId);
  const items = await tx.query<Record<string, unknown>>(
    `select q.id, q.kind, q.subject, q.body, q.rating, q.status, q.answer, q.answered_at, q.created_at,
            u.full_name as answered_by, pu.full_name as raised_by
       from project_queries q
       left join users u on u.tenant_id = q.tenant_id and u.id = q.answered_by
       left join portal_users pu on pu.tenant_id = q.tenant_id and pu.id = q.portal_user_id
      where q.tenant_id = $1 and q.project_id = $2 order by q.created_at desc`,
    [p.tenantId, projectId],
  );
  return { items, canPost: level !== 'view' };
}

/** Client posts a query, a piece of feedback, or a support request on the project. */
export async function portalCreateQuery(
  tx: Tx,
  p: PortalPrincipal,
  projectId: string,
  input: { kind?: string; subject: string; body?: string | null; rating?: number | null },
) {
  await portalProjectAccess(tx, p, projectId, 'member');
  const subject = (input.subject ?? '').trim();
  if (!subject) throw badRequest('A subject is required');
  const kind = ['query', 'feedback', 'support'].includes(input.kind ?? '') ? input.kind : 'query';
  const rating = input.rating && input.rating >= 1 && input.rating <= 5 ? Math.round(input.rating) : null;
  const r = await tx.one<{ id: string }>(
    `insert into project_queries (tenant_id, project_id, kind, subject, body, rating, portal_user_id)
     values ($1, $2, $3, $4, $5, $6, $7) returning id`,
    [p.tenantId, projectId, kind, subject.slice(0, 200), (input.body ?? '').slice(0, 8000) || null, rating, p.portalUserId],
  );
  await logClientActivity(tx, p.tenantId, p.portalUserId, 'create', 'project_query', r!.id, { kind, subject: subject.slice(0, 200) });
  return { id: r!.id };
}

/* ─────────────────────────── client-created work items (#5) ─────────────────────────── */

/** The project's active sprint, creating a two-week one if none is running. */
async function ensureActiveSprint(tx: Tx, tenantId: string, projectId: string): Promise<string> {
  const s = await tx.one<{ id: string }>(`select id from project_sprints where tenant_id = $1 and project_id = $2 and status = 'active' limit 1`, [tenantId, projectId]);
  if (s) return s.id;
  const n = await tx.one<{ id: string }>(
    `insert into project_sprints (tenant_id, project_id, name, start_date, end_date, status, started_at)
     values ($1, $2, 'Current sprint', current_date, current_date + 14, 'active', now()) returning id`,
    [tenantId, projectId],
  );
  return n!.id;
}

/** A catch-all epic that groups everything the client raises, created once per project. */
async function ensureClientEpic(tx: Tx, tenantId: string, projectId: string): Promise<string> {
  const e = await tx.one<{ id: string }>(`select id from project_tasks where tenant_id = $1 and project_id = $2 and work_type = 'epic' and name = 'Client requests' limit 1`, [tenantId, projectId]);
  if (e) return e.id;
  const num = await nextTaskNumber(tx, tenantId, projectId);
  const n = await tx.one<{ id: string }>(
    `insert into project_tasks (tenant_id, project_id, task_number, name, work_type, status, priority, backlog_rank, created_by, reporter_id)
     values ($1, $2, $3, 'Client requests', 'epic', 'open', 'medium', $3, null, null) returning id`,
    [tenantId, projectId, num],
  );
  return n!.id;
}

async function nextTaskNumber(tx: Tx, tenantId: string, projectId: string): Promise<number> {
  const r = await tx.one<{ n: number }>(`select coalesce(max(task_number), 0) + 1 as n from project_tasks where tenant_id = $1 and project_id = $2`, [tenantId, projectId]);
  return r!.n;
}

/**
 * Client raises a bug or a feature request. It is auto-bucketed into the active sprint and the
 * "Client requests" epic (both created on the fly if missing), so it lands straight in the team's
 * workflow. Returns the new item plus the staff recipients to notify by email.
 */
export async function portalCreateWorkItem(
  tx: Tx,
  p: PortalPrincipal,
  projectId: string,
  input: { kind?: string; name: string; description?: string | null; priority?: string | null },
) {
  await portalProjectAccess(tx, p, projectId, 'member');
  const name = (input.name ?? '').trim();
  if (!name) throw badRequest('A title is required');
  // the client may raise a bug or a feature request; everything else is staff-created
  const workType = input.kind === 'bug' ? 'bug' : 'feature';
  const priority = ['low', 'medium', 'high', 'urgent'].includes(input.priority ?? '') ? input.priority : 'medium';
  const sprintId = await ensureActiveSprint(tx, p.tenantId, projectId);
  const epicId = await ensureClientEpic(tx, p.tenantId, projectId);
  const num = await nextTaskNumber(tx, p.tenantId, projectId);
  const raiser = await tx.one<{ full_name: string | null; email: string }>(`select full_name, email from portal_users where tenant_id = $1 and id = $2`, [p.tenantId, p.portalUserId]);
  const who = raiser?.full_name || raiser?.email || 'the client';
  const desc = `${(input.description ?? '').slice(0, 19000)}\n\n— Raised in the client portal by ${who}`.trim();
  const r = await tx.one<{ id: string; task_number: number }>(
    `insert into project_tasks (tenant_id, project_id, task_number, name, description, work_type, status, priority, sprint_id, epic_id, backlog_rank, tags, created_by, reporter_id)
     values ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $9, $3, array['client-raised'], null, null) returning id, task_number`,
    [p.tenantId, projectId, num, name.slice(0, 300), desc, workType, priority, sprintId, epicId],
  );
  await logClientActivity(tx, p.tenantId, p.portalUserId, 'create', 'project_task', r!.id, { work_type: workType, name: name.slice(0, 300) });
  const proj = await tx.one<{ name: string; work_key: string | null }>(`select name, work_key from projects where tenant_id = $1 and id = $2`, [p.tenantId, projectId]);
  // staff on the project (with an email) are the ones to notify
  const staff = await tx.query<{ email: string }>(
    `select distinct u.email from project_members m join users u on u.tenant_id = m.tenant_id and u.id = m.user_id
      where m.tenant_id = $1 and m.project_id = $2 and u.email is not null and u.status = 'active'`,
    [p.tenantId, projectId],
  );
  return {
    id: r!.id,
    notify: {
      emails: staff.map((s) => s.email),
      projectName: proj?.name ?? 'your project',
      itemKey: proj?.work_key ? `${proj.work_key}-${r!.task_number}` : `#${r!.task_number}`,
      workType,
      name: name.slice(0, 300),
      raisedBy: who,
    },
  };
}

/* ─────────────────────────── client documents (#7) ─────────────────────────── */

/** Documents staff have explicitly shared with the client on this project. Default: none. */
export async function portalClientDocuments(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const items = await tx.query<Record<string, unknown>>(
    `select d.id, d.title, d.category, d.notes, d.created_at, f.name as file_name, f.content_type, f.size_bytes::float8 as size, f.drive_link
       from project_documents d join files f on f.tenant_id = d.tenant_id and f.id = d.file_id
      where d.tenant_id = $1 and d.project_id = $2 and d.client_visible = true and f.deleted_at is null
      order by d.created_at desc`,
    [p.tenantId, projectId],
  );
  return { items };
}

/** Confirm a document is shared with this client on an accessible project; returns the file id + any Drive link. */
export async function portalDocFile(tx: Tx, p: PortalPrincipal, projectId: string, docId: string): Promise<{ fileId: string; driveLink: string | null }> {
  await portalProjectAccess(tx, p, projectId);
  const d = await tx.one<{ file_id: string; drive_link: string | null }>(
    `select d.file_id, f.drive_link from project_documents d join files f on f.tenant_id = d.tenant_id and f.id = d.file_id
      where d.tenant_id = $1 and d.project_id = $2 and d.id = $3 and d.client_visible = true and f.deleted_at is null`,
    [p.tenantId, projectId, docId],
  );
  if (!d) throw badRequest('Document not available');
  return { fileId: d.file_id, driveLink: d.drive_link };
}

/* ─────────────────────────── release artifacts (#8) ─────────────────────────── */

/** Confirm a file belongs to a release channel of an accessible project, so the client may download it. */
export async function portalReleaseFile(tx: Tx, p: PortalPrincipal, projectId: string, fileId: string): Promise<string> {
  await portalProjectAccess(tx, p, projectId);
  const ok = await tx.one<{ id: string }>(
    `select f.id from files f
       join project_release_channels ch on ch.tenant_id = f.tenant_id and f.id = any(ch.file_ids)
      where f.tenant_id = $1 and ch.project_id = $2 and f.id = $3 and f.deleted_at is null`,
    [p.tenantId, projectId, fileId],
  );
  if (!ok) throw badRequest('File not available');
  return fileId;
}

/* ─────────────────────────── dashboard (#9) ─────────────────────────── */

/** A progress snapshot for the client: work status mix, active sprint, milestones and releases. */
export async function portalDashboard(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const byStatus = await tx.query<{ status: string; n: number }>(
    `select status, count(*)::int as n from project_tasks where tenant_id = $1 and project_id = $2 and work_type <> 'epic' group by status`,
    [p.tenantId, projectId],
  );
  const statusCounts: Record<string, number> = {};
  let totalItems = 0;
  for (const r of byStatus) { statusCounts[r.status] = r.n; totalItems += r.n; }
  const done = statusCounts.done ?? 0;
  const activeSprint = await tx.one<Record<string, unknown>>(
    `select name, start_date, end_date, committed_points::float8 as committed_points, completed_points::float8 as completed_points,
            (select count(*)::int from project_tasks t where t.tenant_id = s.tenant_id and t.sprint_id = s.id and t.work_type <> 'epic') as items,
            (select count(*)::int from project_tasks t where t.tenant_id = s.tenant_id and t.sprint_id = s.id and t.work_type <> 'epic' and t.status = 'done') as items_done
       from project_sprints s where s.tenant_id = $1 and s.project_id = $2 and s.status = 'active' limit 1`,
    [p.tenantId, projectId],
  );
  const ms = await tx.one<{ total: number; done: number }>(
    `select count(*)::int as total, count(*) filter (where status in ('done', 'completed'))::int as done from project_milestones where tenant_id = $1 and project_id = $2`,
    [p.tenantId, projectId],
  );
  const rel = await tx.one<{ total: number; released: number }>(
    `select count(*)::int as total, count(*) filter (where status = 'released')::int as released from project_releases where tenant_id = $1 and project_id = $2`,
    [p.tenantId, projectId],
  );
  const openQueries = await tx.one<{ n: number }>(`select count(*)::int as n from project_queries where tenant_id = $1 and project_id = $2 and status = 'open'`, [p.tenantId, projectId]);
  return {
    totalItems,
    done,
    percentDone: totalItems ? Math.round((done / totalItems) * 100) : 0,
    statusCounts,
    activeSprint,
    milestones: ms ?? { total: 0, done: 0 },
    releases: rel ?? { total: 0, released: 0 },
    openQueries: openQueries?.n ?? 0,
  };
}

/* ─────────────────────────── client sign-off (review / edit / approve) ─────────────────────────── */

/** Items on this project awaiting the client's sign-off (pending, or sent back for changes). */
export async function portalSignoffList(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const key = (await tx.one<{ work_key: string | null }>(`select work_key from projects where tenant_id = $1 and id = $2`, [p.tenantId, projectId]))?.work_key ?? 'ITEM';
  const rows = await tx.query<Record<string, any>>(
    `select id, task_number, name, description, work_type, due_date::text as due_date, signoff_status, signoff_requested_at, signoff_note
       from project_tasks where tenant_id = $1 and project_id = $2 and signoff_status in ('pending', 'changes') order by signoff_requested_at nulls last, task_number`,
    [p.tenantId, projectId],
  );
  return rows.map((t) => ({ id: t.id, key: `${key}-${t.task_number}`, name: t.name, description: t.description, workType: t.work_type, dueDate: t.due_date, status: t.signoff_status, note: t.signoff_note, requestedAt: t.signoff_requested_at }));
}

/** Count of items awaiting this client's sign-off across their projects (portal nav badge). */
export async function portalSignoffCount(tx: Tx, p: PortalPrincipal): Promise<number> {
  const r = await tx.one<{ n: number }>(
    `select count(*)::int as n from project_tasks t
       join portal_project_members m on m.tenant_id = t.tenant_id and m.project_id = t.project_id and m.portal_user_id = $2
       join projects pr on pr.tenant_id = t.tenant_id and pr.id = t.project_id and pr.account_id = $3 and pr.deleted_at is null and pr.project_kind = 'client'
      where t.tenant_id = $1 and t.signoff_status = 'pending'`,
    [p.tenantId, p.portalUserId, p.accountId],
  );
  return r?.n ?? 0;
}

/** Client edits an item up for sign-off: title, description, acceptance details (due date). */
export async function portalSignoffEdit(tx: Tx, p: PortalPrincipal, projectId: string, taskId: string, input: { name?: string; description?: string | null; dueDate?: string | null }) {
  await portalProjectAccess(tx, p, projectId, 'member');
  const t = await tx.one<{ signoff_status: string | null }>(`select signoff_status from project_tasks where tenant_id = $1 and id = $2 and project_id = $3`, [p.tenantId, taskId, projectId]);
  if (!t) throw notFound('Item not found');
  if (!['pending', 'changes'].includes(t.signoff_status ?? '')) throw badRequest('This item is not open for sign-off');
  const sets: string[] = [];
  const vals: unknown[] = [p.tenantId, taskId];
  let i = 3;
  if (input.name !== undefined) {
    if (!input.name.trim()) throw badRequest('A title is required');
    sets.push(`name = $${i++}`);
    vals.push(input.name.trim().slice(0, 300));
  }
  if (input.description !== undefined) {
    sets.push(`description = $${i++}`);
    vals.push((input.description ?? '').slice(0, 20000) || null);
  }
  if (input.dueDate !== undefined) {
    sets.push(`due_date = $${i++}`);
    vals.push(input.dueDate || null);
  }
  if (!sets.length) return { ok: true };
  await tx.query(`update project_tasks set ${sets.join(', ')}, updated_at = now() where tenant_id = $1 and id = $2`, vals);
  await logClientActivity(tx, p.tenantId, p.portalUserId, 'edit', 'project_task', taskId, input as Record<string, unknown>);
  return { ok: true };
}

/** Client approves an item, or sends it back with a note (changes requested). */
export async function portalSignoffDecide(tx: Tx, p: PortalPrincipal, projectId: string, taskId: string, input: { decision: 'approve' | 'changes'; note?: string | null }) {
  await portalProjectAccess(tx, p, projectId, 'member');
  const t = await tx.one<Record<string, any>>(`select task_number, name, signoff_status from project_tasks where tenant_id = $1 and id = $2 and project_id = $3`, [p.tenantId, taskId, projectId]);
  if (!t) throw notFound('Item not found');
  if (!['pending', 'changes'].includes(t.signoff_status ?? '')) throw badRequest('This item is not open for sign-off');
  const note = input.note?.trim()?.slice(0, 2000) || null;
  if (input.decision === 'changes' && !note) throw badRequest('Add a note describing the changes you need');
  const who = await tx.one<{ full_name: string | null; email: string }>(`select full_name, email from portal_users where tenant_id = $1 and id = $2`, [p.tenantId, p.portalUserId]);
  const actor = who?.full_name || who?.email || 'the client';
  const status = input.decision === 'approve' ? 'approved' : 'changes';
  await tx.query(`update project_tasks set signoff_status = $3, signoff_at = now(), signoff_actor = $4, signoff_note = $5, updated_at = now() where tenant_id = $1 and id = $2`, [p.tenantId, taskId, status, actor, note]);
  await tx.query(
    `insert into project_task_history (tenant_id, project_id, task_id, actor_id, field, new_value) values ($1, $2, $3, null, 'signoff', $4)`,
    [p.tenantId, projectId, taskId, status === 'approved' ? `approved by ${actor}` : `changes requested by ${actor}${note ? `: ${note.slice(0, 200)}` : ''}`],
  );
  await logClientActivity(tx, p.tenantId, p.portalUserId, input.decision === 'approve' ? 'approve' : 'request_changes', 'project_task', taskId, { note });
  const proj = await tx.one<{ name: string; work_key: string | null }>(`select name, work_key from projects where tenant_id = $1 and id = $2`, [p.tenantId, projectId]);
  return {
    ok: true,
    status,
    notify: {
      projectName: proj?.name ?? 'your project',
      itemKey: proj?.work_key ? `${proj.work_key}-${t.task_number}` : `#${t.task_number}`,
      name: t.name as string,
      decision: input.decision,
      actor,
      note,
    },
  };
}
