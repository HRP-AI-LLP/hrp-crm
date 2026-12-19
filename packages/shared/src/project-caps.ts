/**
 * Fine-grained project capabilities. The three access LEVELS (manager / member / viewer) stay the
 * coarse gate; capabilities refine what a *member* may do, by their role TITLE — so a trainee and a
 * senior developer are both "members" but a trainee can only file bugs/tasks/sub-tasks while a senior
 * can edit stories, and only leads/PMs touch sprints, the board, or approve a merge.
 *
 * Managers (and the project owner / a projects-admin) implicitly have every capability — they are the
 * ones who configure the matrix. Capabilities for each role come from DEFAULT_ROLE_CAPS and can be
 * overridden per workspace in project_role_catalog.caps by an admin, owner or manager.
 */
export type ProjectRoleLevel = 'manager' | 'member' | 'viewer';

export const CAP_WORK_TYPES = ['epic', 'feature', 'story', 'task', 'bug', 'subtask', 'spike', 'chore'] as const;
export type CapWorkType = (typeof CAP_WORK_TYPES)[number];

/** Build the per-type caps, e.g. "story.create" | "story.edit" | "story.delete". */
const typeCaps = (action: 'create' | 'edit' | 'delete') => CAP_WORK_TYPES.map((t) => `${t}.${action}` as const);

export const PROJECT_CAPS = [
  ...typeCaps('create'),
  ...typeCaps('edit'),
  ...typeCaps('delete'),
  'item.transition', // move items across board states
  'item.assign',
  'item.comment',
  'item.link',
  'sprint.manage', // create / edit / delete / start / close sprints
  'board.manage', // columns, workflow, board settings
  'backlog.manage', // rank / plan the backlog
  'repo.clone', // clone the repo locally through SanchalanOS + connect an IDE via MCP
  'repo.download', // download a zip of the code (deliverable)
  'code.submit', // submit changes back to SanchalanOS for review
  'review.approve', // approve a reviewed submission so SanchalanOS pushes / merges to GitHub
] as const;
export type ProjectCap = (typeof PROJECT_CAPS)[number];

/** Human labels + grouping for the caps editor UI. */
export const CAP_GROUPS: { group: string; caps: { cap: ProjectCap; label: string }[] }[] = [
  {
    group: 'Work items',
    caps: [
      ...CAP_WORK_TYPES.flatMap((t) => [
        { cap: `${t}.create` as ProjectCap, label: `Create ${t}` },
        { cap: `${t}.edit` as ProjectCap, label: `Edit ${t}` },
        { cap: `${t}.delete` as ProjectCap, label: `Delete ${t}` },
      ]),
    ],
  },
  {
    group: 'Board',
    caps: [
      { cap: 'item.transition', label: 'Move items on the board' },
      { cap: 'item.assign', label: 'Assign items' },
      { cap: 'item.comment', label: 'Comment' },
      { cap: 'item.link', label: 'Link items' },
      { cap: 'sprint.manage', label: 'Manage sprints' },
      { cap: 'board.manage', label: 'Manage board & workflow' },
      { cap: 'backlog.manage', label: 'Manage the backlog' },
    ],
  },
  {
    group: 'Code & delivery',
    caps: [
      { cap: 'repo.clone', label: 'Clone the repo (via SanchalanOS) + connect an IDE' },
      { cap: 'repo.download', label: 'Download the code (zip)' },
      { cap: 'code.submit', label: 'Submit changes to SanchalanOS' },
      { cap: 'review.approve', label: 'Approve a submission (push / merge to GitHub)' },
    ],
  },
];

const ALL: ProjectCap[] = [...PROJECT_CAPS];
const forTypes = (types: CapWorkType[], actions: ('create' | 'edit' | 'delete')[]): ProjectCap[] =>
  types.flatMap((t) => actions.map((a) => `${t}.${a}` as ProjectCap));

const BOARD_BASICS: ProjectCap[] = ['item.transition', 'item.assign', 'item.comment', 'item.link'];
const DEV_TOOLS: ProjectCap[] = ['repo.clone', 'code.submit'];

// trainee / fresher / intern / junior: file bugs, tasks, sub-tasks (and edit those); never stories, epics, features or sprints
const JUNIOR: ProjectCap[] = [...forTypes(['bug', 'task', 'subtask'], ['create', 'edit']), ...BOARD_BASICS, ...DEV_TOOLS];
// QA / testers
const QA: ProjectCap[] = [...forTypes(['bug', 'task', 'subtask'], ['create', 'edit']), ...BOARD_BASICS, ...DEV_TOOLS];
// mid developers: + stories (create/edit), + spikes/chores, delete their small items
const DEV: ProjectCap[] = [...forTypes(['story', 'task', 'bug', 'subtask', 'spike', 'chore'], ['create', 'edit']), ...forTypes(['task', 'bug', 'subtask'], ['delete']), ...BOARD_BASICS, ...DEV_TOOLS, 'backlog.manage'];
// senior engineers: + features, + delete more; still not epics/sprints/board/approve
const SENIOR: ProjectCap[] = [...forTypes(['feature', 'story', 'task', 'bug', 'subtask', 'spike', 'chore'], ['create', 'edit']), ...forTypes(['story', 'task', 'bug', 'subtask', 'spike', 'chore'], ['delete']), ...BOARD_BASICS, ...DEV_TOOLS, 'backlog.manage'];
// business analyst / product-side (no code tools)
const ANALYST: ProjectCap[] = [...forTypes(['epic', 'feature', 'story', 'task', 'bug', 'subtask'], ['create', 'edit']), ...BOARD_BASICS, 'backlog.manage'];
// designers (no code tools)
const DESIGN: ProjectCap[] = [...forTypes(['task', 'bug', 'subtask'], ['create', 'edit']), ...BOARD_BASICS];
// viewer-ish: just comment
const VIEWER: ProjectCap[] = ['item.comment'];

/** Explicit defaults per built-in role key (keys from PROJECT_ROLE_CATALOG). */
export const DEFAULT_ROLE_CAPS: Record<string, ProjectCap[]> = {
  // leadership / management → everything
  delivery_manager: ALL, program_manager: ALL, project_manager: ALL, engineering_manager: ALL,
  architect: ALL, tech_lead: ALL, team_lead: ALL, scrum_master: ALL, product_owner: ALL, qa_lead: ALL,
  // engineering
  principal_engineer: SENIOR, staff_engineer: SENIOR, senior_developer: SENIOR,
  developer: DEV, frontend_developer: DEV, backend_developer: DEV, fullstack_developer: DEV, mobile_developer: DEV,
  junior_developer: JUNIOR, trainee: JUNIOR, fresher: JUNIOR, intern: JUNIOR,
  // data & ai
  data_scientist: DEV, data_engineer: DEV, ai_engineer: DEV, ml_engineer: DEV, mlops_engineer: DEV, data_analyst: ANALYST,
  // quality
  qa_engineer: QA, sdet: QA, automation_engineer: QA,
  // operations
  devops_engineer: DEV, sre: DEV, cloud_engineer: DEV, security_engineer: DEV,
  // design & product
  ux_designer: DESIGN, ui_designer: DESIGN, business_analyst: ANALYST,
};

/** Caps a role gets by default when it has no explicit entry: by its access level. */
export function defaultCapsForLevel(level: ProjectRoleLevel): ProjectCap[] {
  return level === 'manager' ? ALL : level === 'member' ? DEV : VIEWER;
}

/** Resolve the effective caps for a role: an explicit override wins, else the role's default, else the level default. */
export function resolveRoleCaps(roleKey: string | null | undefined, level: ProjectRoleLevel, override?: string[] | null): ProjectCap[] {
  if (override && override.length) return override.filter((c): c is ProjectCap => (PROJECT_CAPS as readonly string[]).includes(c));
  if (roleKey && DEFAULT_ROLE_CAPS[roleKey]) return DEFAULT_ROLE_CAPS[roleKey]!;
  return defaultCapsForLevel(level);
}

export const hasCap = (caps: readonly string[] | null | undefined, cap: ProjectCap): boolean => !!caps && caps.includes(cap);
