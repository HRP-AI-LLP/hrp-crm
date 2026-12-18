import type { FieldDef } from './fields';
import type { PageLayout, ValidationRule } from './layout';
import type { EffectivePermissions } from './permissions';

/** Shapes exchanged between the API and the SPA. */

export interface ObjectMeta {
  key: string;
  label: string;
  plural: string;
  icon: string | null;
  isStandard: boolean;
  moduleKey: string | null;
  fields: FieldDef[];
  /** saved page layout (null = default single section) */
  layout?: PageLayout | null;
  validationRules?: ValidationRule[];
}

export interface StageMeta {
  id: string;
  key: string;
  label: string;
  position: number;
  probability: number;
  category: 'open' | 'won' | 'lost';
  color: string | null;
}

export interface PipelineMeta {
  id: string;
  objectKey: string;
  name: string;
  isDefault: boolean;
  stages: StageMeta[];
}

export interface TenantMeta {
  tenant: { id: string; slug: string; name: string; metaVersion: number; security?: SecurityPolicy };
  objects: ObjectMeta[];
  pipelines: PipelineMeta[];
  modules: { key: string; version: string; enabled: boolean }[];
  /** routing, scoring and approval rules (server-evaluated; admins edit them in Settings) */
  automation?: AutomationMeta;
}

export interface RuleCriterion {
  field: string;
  op: string;
  value?: unknown;
}

export interface AssignmentRuleMeta {
  id: string;
  objectKey: string;
  name: string;
  criteria: RuleCriterion[];
  strategy: 'round_robin' | 'load_balanced' | 'fixed';
  userIds: string[];
  teamId: string | null;
}

export interface ScoringRuleMeta {
  id: string;
  objectKey: string;
  name: string;
  criteria: RuleCriterion[];
  points: number;
}

export interface ApprovalRuleMeta {
  id: string;
  objectKey: string;
  name: string;
  criteria: RuleCriterion[];
  approverType: 'manager' | 'user' | 'role' | 'owner';
  approverId: string | null;
  approverRole: string | null;
}

export interface AutomationMeta {
  assignment: AssignmentRuleMeta[];
  scoring: { rules: ScoringRuleMeta[]; hot: number; warm: number };
  approval: ApprovalRuleMeta[];
}

export interface SecurityPolicy {
  /** every member must use two-factor sign-in */
  requireMfa?: boolean;
  /** sign-in and API access only from these IPv4/IPv6 addresses or CIDR ranges (empty = anywhere) */
  ipAllowlist?: string[];
  /** ISO-3166 alpha-2 country codes access is allowed from (empty = anywhere) */
  countries?: string[];
  /** minutes of inactivity before a session is auto signed out (0 or absent = never) */
  idleLogoutMin?: number;
}

export interface MeResponse {
  user: { id: string; email: string; fullName: string; isOwner: boolean; roles: string[]; attributes: Record<string, unknown> };
  tenant: { id: string; slug: string; name: string };
  permissions: EffectivePermissions;
}

export interface RecordDto {
  id: string;
  object: string;
  title: string;
  version: number;
  created_at: string;
  updated_at: string;
  [field: string]: unknown;
}

export interface ListResponse<T> {
  items: T[];
  nextCursor: string | null;
  total?: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown; requestId?: string };
}
