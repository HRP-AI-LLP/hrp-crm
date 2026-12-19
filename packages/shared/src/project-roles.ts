/**
 * Project membership roles (IT-project specific). The project authorization engine has three access
 * LEVELS — manager (manage: add/edit/delete everything in the project), member (add/edit work, log
 * time) and viewer (read only). A role is a job TITLE mapped to one of those levels, so a project can
 * staff real roles (delivery manager, senior developer, QA engineer, …) while access stays governed
 * by the level. Admins can add more roles (title + level) per workspace.
 */
export type ProjectRoleLevel = 'manager' | 'member' | 'viewer';
export interface ProjectRoleDef {
  key: string;
  label: string;
  level: ProjectRoleLevel;
  group: string;
}

/** Built-in roles, ordered top → bottom by seniority within each group. */
export const PROJECT_ROLE_CATALOG: ProjectRoleDef[] = [
  // Leadership & management (manage)
  { key: 'delivery_manager', label: 'Delivery manager', level: 'manager', group: 'Leadership & management' },
  { key: 'program_manager', label: 'Program manager', level: 'manager', group: 'Leadership & management' },
  { key: 'project_manager', label: 'Project manager', level: 'manager', group: 'Leadership & management' },
  { key: 'engineering_manager', label: 'Engineering manager', level: 'manager', group: 'Leadership & management' },
  { key: 'architect', label: 'Architect', level: 'manager', group: 'Leadership & management' },
  { key: 'tech_lead', label: 'Tech lead', level: 'manager', group: 'Leadership & management' },
  { key: 'team_lead', label: 'Team lead', level: 'manager', group: 'Leadership & management' },
  { key: 'scrum_master', label: 'Scrum master', level: 'manager', group: 'Leadership & management' },
  { key: 'product_owner', label: 'Product owner', level: 'manager', group: 'Leadership & management' },
  // Engineering (member)
  { key: 'principal_engineer', label: 'Principal engineer', level: 'member', group: 'Engineering' },
  { key: 'staff_engineer', label: 'Staff engineer', level: 'member', group: 'Engineering' },
  { key: 'senior_developer', label: 'Senior developer', level: 'member', group: 'Engineering' },
  { key: 'developer', label: 'Developer', level: 'member', group: 'Engineering' },
  { key: 'junior_developer', label: 'Junior developer', level: 'member', group: 'Engineering' },
  { key: 'frontend_developer', label: 'Frontend developer', level: 'member', group: 'Engineering' },
  { key: 'backend_developer', label: 'Backend developer', level: 'member', group: 'Engineering' },
  { key: 'fullstack_developer', label: 'Full-stack developer', level: 'member', group: 'Engineering' },
  { key: 'mobile_developer', label: 'Mobile developer', level: 'member', group: 'Engineering' },
  // Data & AI (member)
  { key: 'data_scientist', label: 'Data scientist', level: 'member', group: 'Data & AI' },
  { key: 'data_engineer', label: 'Data engineer', level: 'member', group: 'Data & AI' },
  { key: 'ai_engineer', label: 'AI engineer', level: 'member', group: 'Data & AI' },
  { key: 'ml_engineer', label: 'ML engineer', level: 'member', group: 'Data & AI' },
  { key: 'mlops_engineer', label: 'MLOps engineer', level: 'member', group: 'Data & AI' },
  { key: 'data_analyst', label: 'Data analyst', level: 'member', group: 'Data & AI' },
  // Quality (member, lead manages)
  { key: 'qa_lead', label: 'QA lead', level: 'manager', group: 'Quality' },
  { key: 'qa_engineer', label: 'QA engineer', level: 'member', group: 'Quality' },
  { key: 'sdet', label: 'SDET', level: 'member', group: 'Quality' },
  { key: 'automation_engineer', label: 'Automation engineer', level: 'member', group: 'Quality' },
  // Operations (member)
  { key: 'devops_engineer', label: 'DevOps engineer', level: 'member', group: 'Operations' },
  { key: 'sre', label: 'Site reliability engineer (SRE)', level: 'member', group: 'Operations' },
  { key: 'cloud_engineer', label: 'Cloud engineer', level: 'member', group: 'Operations' },
  { key: 'security_engineer', label: 'Security engineer', level: 'member', group: 'Operations' },
  // Design & product (member)
  { key: 'ux_designer', label: 'UX designer', level: 'member', group: 'Design & product' },
  { key: 'ui_designer', label: 'UI designer', level: 'member', group: 'Design & product' },
  { key: 'business_analyst', label: 'Business analyst', level: 'member', group: 'Design & product' },
  // Business (member)
  { key: 'sales_marketing', label: 'Sales / Marketing', level: 'member', group: 'Business' },
  { key: 'account_manager', label: 'Account manager', level: 'member', group: 'Business' },
  // Entry level (member)
  { key: 'trainee', label: 'Trainee / Fresher', level: 'member', group: 'Entry level' },
  { key: 'intern', label: 'Intern', level: 'member', group: 'Entry level' },
  // External (view)
  { key: 'client_customer', label: 'Client / Customer', level: 'viewer', group: 'External' },
  { key: 'stakeholder', label: 'Stakeholder', level: 'viewer', group: 'External' },
  // Generic / legacy
  { key: 'manager', label: 'Manager', level: 'manager', group: 'General' },
  { key: 'member', label: 'Member', level: 'member', group: 'General' },
  { key: 'viewer', label: 'Viewer', level: 'viewer', group: 'General' },
];

export const PROJECT_ROLE_BY_KEY: Record<string, ProjectRoleDef> = Object.fromEntries(PROJECT_ROLE_CATALOG.map((r) => [r.key, r]));

/** The access level for a role key: a built-in role, else a workspace custom role, else 'member'. */
export function projectRoleLevel(key: string | null | undefined, custom?: { key: string; level: ProjectRoleLevel }[]): ProjectRoleLevel {
  if (!key) return 'member';
  if (key === 'manager' || key === 'member' || key === 'viewer') return key;
  return PROJECT_ROLE_BY_KEY[key]?.level ?? custom?.find((c) => c.key === key)?.level ?? 'member';
}
