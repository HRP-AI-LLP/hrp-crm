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
import { portalProjectAccess, type PortalPrincipal } from './portal';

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

/** Releases + how many work items are tagged to each. */
export async function portalReleases(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const items = await tx.query<Record<string, unknown>>(
    `select r.id, r.name, r.version, r.target_date, r.status, r.released_at, r.notes,
            (select count(*) from project_tasks t where t.tenant_id = r.tenant_id and t.release_id = r.id) as item_count
       from project_releases r where r.tenant_id = $1 and r.project_id = $2 order by coalesce(r.released_at, r.target_date) desc nulls last, r.created_at desc`,
    [p.tenantId, projectId],
  );
  return { items };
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

/** Shared saved queries for the project (read-only list of names). */
export async function portalQueries(tx: Tx, p: PortalPrincipal, projectId: string) {
  await portalProjectAccess(tx, p, projectId);
  const items = await tx.query<{ id: string; name: string; columns: string[] }>(
    `select id, name, columns from pm_queries where tenant_id = $1 and project_id = $2 and shared = true order by name`,
    [p.tenantId, projectId],
  );
  return { items };
}
