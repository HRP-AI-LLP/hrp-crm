import { areaOfObject, canUseArea } from './access';
/**
 * RBAC + ABAC permission model.
 *
 * A role's `permissions` jsonb:
 * {
 *   "objects":    { "*": {read,create,update,delete}, "lead": {...} },          // RBAC, record scope
 *   "fields":     { "lead": { "annual_income": "hidden", "ai_score": "read" } }, // field-level security
 *   "conditions": { "lead": [ { "field": "region", "op": "eq", "value": "$user.region" } ] }, // ABAC
 *   "admin":      ["*"] | ["users","roles","metadata","modules","workflows","domains","audit","channels","ai"]
 * }
 *
 * Record scope: none < own (owner_id = me) < team (me or my direct reports) < all.
 * Multiple roles merge to the most permissive grant. ABAC conditions on one role restrict only that
 * role's grant: a user is unrestricted if any granting role has no conditions; otherwise the
 * condition groups are OR-ed (each group AND-ed).
 */
import { z } from 'zod';

export const ACCESS_LEVELS = ['none', 'own', 'team', 'all'] as const;
export type Access = (typeof ACCESS_LEVELS)[number];
export type FieldAccess = 'hidden' | 'read' | 'edit';
export const ADMIN_AREAS = ['users', 'roles', 'metadata', 'modules', 'workflows', 'domains', 'audit', 'channels', 'ai', 'operations', 'billing', 'privacy', 'developers', 'campaigns', 'books', 'projects', 'manufacturing', 'organisation', 'compliance', 'margins', 'credit', 'pricing', 'channel', 'quality', 'vault', 'analytics'] as const;
export type AdminArea = (typeof ADMIN_AREAS)[number];

export interface ObjectPerm {
  read: Access;
  create: boolean;
  update: Access;
  delete: Access;
}

export const conditionSchema = z.object({
  field: z.string().min(1),
  op: z.enum(['eq', 'neq', 'in']),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
});
export type Condition = z.infer<typeof conditionSchema>;

const access = z.enum(ACCESS_LEVELS);
export const rolePermissionsSchema = z.object({
  objects: z
    .record(z.string(), z.object({ read: access.optional(), create: z.boolean().optional(), update: access.optional(), delete: access.optional() }))
    .optional(),
  fields: z.record(z.string(), z.record(z.string(), z.enum(['hidden', 'read', 'edit']))).optional(),
  conditions: z.record(z.string(), z.array(conditionSchema)).optional(),
  admin: z.array(z.string()).optional(),
  /** work areas the role may use (see access.ts); missing = every area */
  apps: z.array(z.string()).optional(),
});
export type RolePermissions = z.infer<typeof rolePermissionsSchema>;

/** Serializable merged permissions (cached at the edge, sent to the SPA). */
export interface EffectivePermissions {
  objects: Record<string, ObjectPerm>;
  fields: Record<string, Record<string, FieldAccess>>;
  /** null = unrestricted; [] would mean "no access" */
  conditions: Record<string, Condition[][] | null>;
  admin: string[];
  /** work areas: ['*'] = all */
  apps: string[];
  /** true when the Projects area was granted only by being on a project team (not a real projects role): limit the nav */
  projectsMemberOnly?: boolean;
}

const NONE: ObjectPerm = { read: 'none', create: false, update: 'none', delete: 'none' };
const rank = (a: Access) => ACCESS_LEVELS.indexOf(a);
const maxAccess = (a: Access, b: Access): Access => (rank(a) >= rank(b) ? a : b);
const fieldRank = { hidden: 0, read: 1, edit: 2 } as const;

function objectPermFor(role: RolePermissions, objectKey: string): ObjectPerm {
  const base = role.objects?.['*'] ?? {};
  const specific = role.objects?.[objectKey] ?? {};
  return {
    read: specific.read ?? base.read ?? 'none',
    create: specific.create ?? base.create ?? false,
    update: specific.update ?? base.update ?? 'none',
    delete: specific.delete ?? base.delete ?? 'none',
  };
}

export function mergePermissions(roles: RolePermissions[], objectKeys: string[]): EffectivePermissions {
  const out: EffectivePermissions = { objects: {}, fields: {}, conditions: {}, admin: [], apps: [] };
  const admin = new Set<string>();
  for (const r of roles) for (const a of r.admin ?? []) admin.add(a);
  out.admin = admin.has('*') ? ['*'] : [...admin].sort();
  const apps = new Set<string>();
  for (const r of roles) for (const a of r.apps ?? ['*']) apps.add(a);
  out.apps = apps.has('*') ? ['*'] : [...apps].sort();

  for (const obj of objectKeys) {
    let merged: ObjectPerm = { ...NONE };
    const groups: Condition[][] = [];
    let unrestricted = false;
    const fieldAcc: Record<string, FieldAccess> = {};
    const granting: RolePermissions[] = [];

    const area = areaOfObject(obj);
    for (const r of roles) {
      // outside its work areas a role grants nothing on records, unless it names the record type itself
      const p = canUseArea(r.apps, area) || r.objects?.[obj] !== undefined ? objectPermFor(r, obj) : NONE;
      merged = {
        read: maxAccess(merged.read, p.read),
        create: merged.create || p.create,
        update: maxAccess(merged.update, p.update),
        delete: maxAccess(merged.delete, p.delete),
      };
      if (p.read !== 'none') {
        granting.push(r);
        const conds = r.conditions?.[obj];
        if (!conds || conds.length === 0) unrestricted = true;
        else groups.push(conds);
      }
    }
    const grantingRoles = granting.length;
    // Field security: a field unlisted in a granting role counts as "edit" for that role;
    // the user gets the most permissive access across granting roles.
    const restricted = new Set(granting.flatMap((r) => Object.keys(r.fields?.[obj] ?? {})));
    for (const k of restricted) {
      const best = Math.max(...granting.map((r) => fieldRank[r.fields?.[obj]?.[k] ?? 'edit']));
      if (best < 2) fieldAcc[k] = best === 0 ? 'hidden' : 'read';
    }

    out.objects[obj] = merged;
    out.fields[obj] = fieldAcc;
    out.conditions[obj] = grantingRoles === 0 ? [] : unrestricted ? null : groups;
  }
  return out;
}

export function objectPerm(p: EffectivePermissions, objectKey: string): ObjectPerm {
  return p.objects[objectKey] ?? NONE;
}

export function fieldAccess(p: EffectivePermissions, objectKey: string, fieldKey: string): FieldAccess {
  const objPerm = objectPerm(p, objectKey);
  if (objPerm.read === 'none') return 'hidden';
  const f = p.fields[objectKey]?.[fieldKey];
  if (f) return f;
  return objPerm.update === 'none' && !objPerm.create ? 'read' : 'edit';
}

export function hasAdmin(p: EffectivePermissions, area: AdminArea | string): boolean {
  return p.admin.includes('*') || p.admin.includes(area);
}

/** Resolves "$user.<attr>" references against the acting user's ABAC attributes. */
export function resolveConditionValue(value: Condition['value'], user: { id: string; attributes: Record<string, unknown> }): unknown {
  if (typeof value === 'string' && value.startsWith('$user.')) {
    const attr = value.slice(6);
    if (attr === 'id') return user.id;
    return user.attributes[attr] ?? null;
  }
  return value;
}

/**
 * What the role editor shows: every admin area and feature switch, grouped by module, in plain words.
 * Feature switches are stored in the role's `admin` list like the admin areas.
 */
export const PERMISSION_GROUPS: { key: string; label: string; items: { key: AdminArea; label: string; help: string }[] }[] = [
  { key: 'workspace', label: 'Workspace administration', items: [
    { key: 'users', label: 'Users', help: 'Invite, deactivate and reset people' },
    { key: 'roles', label: 'Roles & permissions', help: 'Create and change roles (this screen)' },
    { key: 'metadata', label: 'Fields & objects', help: 'Custom fields, objects, layouts and picklists' },
    { key: 'modules', label: 'Apps & modules', help: 'Switch apps and modules on or off' },
    { key: 'workflows', label: 'Automation', help: 'Workflows, assignment rules and approvals' },
    { key: 'domains', label: 'Domains & branding', help: 'Custom domains and email sending' },
    { key: 'audit', label: 'Audit log', help: 'See who changed what' },
    { key: 'privacy', label: 'Privacy & data', help: 'Privacy requests, retention, exports' },
    { key: 'developers', label: 'Developers & connectors', help: 'API keys, webhooks, Teams / Slack / Jira / ERP connectors' },
    { key: 'organisation', label: 'Organisation profile', help: 'Company details, key people, documents' },
  ] },
  { key: 'sales', label: 'Sales & channel', items: [
    { key: 'campaigns', label: 'Campaigns & sequences', help: 'Email campaigns and follow-up sequences' },
    { key: 'channels', label: 'Messaging channels', help: 'WhatsApp, web chat and lead forms' },
    { key: 'pricing', label: 'Price lists & rebates', help: 'Customer price lists, quantity tiers, rebate agreements' },
    { key: 'channel', label: 'Dealers & schemes', help: 'Dealer schemes, incentives and the dealer portal' },
    { key: 'analytics', label: 'Sales analytics', help: 'Company-wide sales, win/loss and dealer reports' },
    { key: 'ai', label: 'AI assistant settings', help: 'AI models, knowledge base, copilots' },
  ] },
  { key: 'finance', label: 'Finance', items: [
    { key: 'billing', label: 'Billing', help: 'Invoices, payments, GST settings' },
    { key: 'books', label: 'Books', help: 'Ledger, banks, bills, reports, closing' },
    { key: 'compliance', label: 'Compliance', help: 'Filing calendar, TDS, the CA portal' },
    { key: 'credit', label: 'Approve credit', help: 'Let orders through over a credit limit or hold' },
    { key: 'margins', label: 'See costs & margins', help: 'Customer profitability, quote margins, cost prices' },
  ] },
  { key: 'operations', label: 'Operations & manufacturing', items: [
    { key: 'operations', label: 'Operations', help: 'Inventory, purchasing, deliveries, installations' },
    { key: 'manufacturing', label: 'Manufacturing', help: 'BOMs, work orders, planning, job work' },
    { key: 'quality', label: 'Quality & CAPA', help: 'Complaints, root cause and corrective actions, warranties' },
  ] },
  { key: 'delivery', label: 'Projects & IT services', items: [
    { key: 'projects', label: 'Projects & IT suite', help: 'Projects, contracts, subscriptions, client assets' },
    { key: 'vault', label: 'Reveal client credentials', help: 'Open passwords kept in the client vault (every reveal is logged)' },
  ] },
];
