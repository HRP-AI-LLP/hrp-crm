import {
  CUSTOM_OBJECT_BASE_FIELDS,
  type ApprovalRuleMeta,
  type AssignmentRuleMeta,
  type FieldDef,
  type RuleCriterion,
  isComputed,
  layoutSchema,
  type ObjectMeta,
  type PipelineMeta,
  type RolePermissions,
  type TenantMeta,
  isStandardObject,
  mergePermissions,
  rolePermissionsSchema,
  STANDARD_FIELDS,
} from '@synapse/shared';
import type { Env, Principal, TenantInfo } from '../env';
import { EdgeCache } from '../lib/cache';
import type { Db, Tx } from '../lib/db';

const TENANT_TTL = 60;

type TenantRow = { tenant_id: string; slug: string; name: string; status: string; meta_version: number };
const toInfo = (r: TenantRow): TenantInfo => ({ id: r.tenant_id, slug: r.slug, name: r.name, status: r.status, metaVersion: r.meta_version });

/** True when the workspace may be chosen by the X-Tenant header on this host. */
export function isAppHost(env: Env, host: string): boolean {
  const h = host.toLowerCase().replace(/:\d+$/, '');
  if (env.APP_HOST && h === env.APP_HOST.toLowerCase()) return true;
  return env.APP_ENV !== 'production' && env.ALLOW_TENANT_HEADER === 'true';
}

/**
 * Resolves the tenant for a request:
 *   1. hostname registry (vanity <slug>.<BASE_DOMAIN> hosts and verified custom domains) — wins always
 *   2. on the shared app host, the workspace chosen at sign-in (X-Tenant header)
 * Either way the access token's audience must match the resolved tenant, and RLS applies.
 */
export async function resolveTenant(env: Env, db: Db, host: string, headerSlug: string | null): Promise<TenantInfo | null> {
  const cache = new EdgeCache(env);
  const h = host.toLowerCase().replace(/:\d+$/, '');
  const byHost = await cache.getOrLoad<TenantInfo | { none: true }>(`p:host:${h}`, { ttlSeconds: TENANT_TTL }, async () => {
    const rows = await db.platform<TenantRow>('select * from app.resolve_tenant_by_host($1)', [h]);
    return rows[0] ? toInfo(rows[0]) : { none: true };
  });
  if (!('none' in byHost)) return byHost;

  if (headerSlug && isAppHost(env, h)) {
    const slug = headerSlug.toLowerCase();
    if (!/^[a-z0-9-]{3,40}$/.test(slug)) return null;
    const bySlug = await cache.getOrLoad<TenantInfo | { none: true }>(`p:slug:${slug}`, { ttlSeconds: TENANT_TTL }, async () => {
      const rows = await db.platform<TenantRow>('select * from app.resolve_tenant_by_slug($1)', [slug]);
      return rows[0] ? toInfo(rows[0]) : { none: true };
    });
    if (!('none' in bySlug)) return bySlug;
  }
  return null;
}

export async function invalidateTenantCache(env: Env, tenant: TenantInfo, host?: string) {
  const cache = new EdgeCache(env);
  await Promise.all([cache.delete(`p:slug:${tenant.slug}`), host ? cache.delete(`p:host:${host.toLowerCase().replace(/:\d+$/, '')}`) : undefined]);
}

// ------------------------------------------------------------------------------------------------
// Metadata (objects + fields + pipelines), cached by (tenant, meta_version, code revision) → safe to
// cache in KV. The code revision changes whenever a release changes the standard fields or their
// choices, so a deploy never serves metadata cached by the previous version.
// ------------------------------------------------------------------------------------------------
const CODE_REV = (() => {
  const text = JSON.stringify([STANDARD_FIELDS, CUSTOM_OBJECT_BASE_FIELDS]);
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(36);
})();

export async function loadMeta(env: Env, tx: Tx, tenant: TenantInfo): Promise<TenantMeta> {
  const cache = new EdgeCache(env);
  return cache.getOrLoad(`t:${tenant.id}:meta:v${tenant.metaVersion}:${CODE_REV}`, { ttlSeconds: 86_400, kv: true }, () => readMeta(tx, tenant));
}

export async function readMeta(tx: Tx, tenant: TenantInfo): Promise<TenantMeta> {
  // sequential on purpose: one pg client per request cannot pipeline concurrent queries
  const objects = await tx.query<{ key: string; label: string; plural_label: string; icon: string | null; is_standard: boolean; module_key: string | null; settings: Record<string, unknown> | null }>(
      `select key, label, plural_label, icon, is_standard, module_key, settings from custom_objects where tenant_id = $1 order by is_standard desc, label`,
      [tenant.id],
    );
  const fields = await tx.query<{ object_key: string; key: string; label: string; field_type: FieldDef['type']; is_required: boolean; is_indexed: boolean; is_pii: boolean; options: FieldDef['options']; help_text: string | null; position: number; module_key: string | null }>(
      `select object_key, key, label, field_type, is_required, is_indexed, is_pii, options, help_text, position, module_key
         from custom_fields where tenant_id = $1 order by position, label`,
      [tenant.id],
    );
  const pipes = await tx.query<{ id: string; object_key: string; name: string; is_default: boolean }>(
      `select id, object_key, name, is_default from pipelines where tenant_id = $1 order by position, name`,
      [tenant.id],
    );
  const stages = await tx.query<{ id: string; pipeline_id: string; key: string; label: string; position: number; probability: number; category: 'open' | 'won' | 'lost'; color: string | null }>(
      `select id, pipeline_id, key, label, position, probability, category, color from pipeline_stages where tenant_id = $1 order by position`,
      [tenant.id],
    );
  const rules = await tx.query<{ id: string; object_key: string; name: string; condition: string; message: string; field_key: string | null; is_active: boolean }>(
      `select id, object_key, name, condition, message, field_key, is_active from validation_rules where tenant_id = $1 order by created_at`,
      [tenant.id],
    );
  const modules = await tx.query<{ module_key: string; version: string; is_enabled: boolean }>(`select module_key, version, is_enabled from tenant_modules where tenant_id = $1`, [tenant.id]);
  const version = await tx.one<{ meta_version: number; security: Record<string, unknown> | null; scoring: { hot?: number; warm?: number } | null }>(
    `select meta_version, settings -> 'security' as security, settings -> 'scoring' as scoring from tenants where id = $1`,
    [tenant.id],
  );
  const assignment = await tx.query<{ id: string; object_key: string; name: string; criteria: RuleCriterion[]; strategy: AssignmentRuleMeta['strategy']; user_ids: string[]; team_id: string | null }>(
    `select id, object_key, name, criteria, strategy, user_ids, team_id from assignment_rules where tenant_id = $1 and is_active order by position, created_at`,
    [tenant.id],
  );
  const scoring = await tx.query<{ id: string; object_key: string; name: string; criteria: RuleCriterion[]; points: number }>(
    `select id, object_key, name, criteria, points from scoring_rules where tenant_id = $1 and is_active order by created_at`,
    [tenant.id],
  );
  const approval = await tx.query<{ id: string; object_key: string; name: string; criteria: RuleCriterion[]; approver_type: ApprovalRuleMeta['approverType']; approver_id: string | null; approver_role: string | null }>(
    `select id, object_key, name, criteria, approver_type, approver_id, approver_role from approval_rules where tenant_id = $1 and is_active order by position, created_at`,
    [tenant.id],
  );
  // dynamic picklists: product categories (as paths) and warehouses
  const cats = await tx.query<{ id: string; name: string; parent_id: string | null }>(`select id, name, parent_id from product_categories where tenant_id = $1 order by position, name`, [tenant.id]);
  const byId = new Map(cats.map((c) => [c.id, c]));
  const path = (c: { name: string; parent_id: string | null }, depth = 0): string => {
    const parent = c.parent_id ? byId.get(c.parent_id) : undefined;
    return parent && depth < 6 ? `${path(parent, depth + 1)} / ${c.name}` : c.name;
  };
  const categoryChoices = cats.map((c) => ({ value: c.id, label: path(c) })).sort((a, b) => a.label.localeCompare(b.label));
  const warehouseChoices = (await tx.query<{ id: string; name: string; code: string }>(`select id, name, code from warehouses where tenant_id = $1 and is_active order by is_default desc, name`, [tenant.id])).map((w) => ({ value: w.id, label: `${w.name} (${w.code})` }));
  const dynamic: Record<string, { value: string; label: string }[]> = { category_id: categoryChoices, warehouse_id: warehouseChoices };
  // objects of a switched-off module/app stay in the database but disappear from the workspace
  const disabled = new Set(modules.filter((m) => !m.is_enabled).map((m) => m.module_key));

  const objectMetas: ObjectMeta[] = objects.filter((o) => !o.module_key || !disabled.has(o.module_key)).map((o) => {
    // choices people added to a standard picklist ("Other…" and a typed value) follow the built-in ones
    const extra = (o.settings?.extraChoices ?? {}) as Record<string, { value: string; label: string }[]>;
    const std = (isStandardObject(o.key) ? STANDARD_FIELDS[o.key] : CUSTOM_OBJECT_BASE_FIELDS).map((f) => {
      if (f.standard && f.type === 'picklist' && dynamic[f.key]) return { ...f, options: { ...f.options, choices: dynamic[f.key] } };
      const more = Array.isArray(extra[f.key]) ? extra[f.key]!.filter((c) => !(f.options?.choices ?? []).some((b) => b.value === c.value)) : [];
      return more.length ? { ...f, options: { ...f.options, choices: [...(f.options?.choices ?? []), ...more] } } : f;
    });
    const stdKeys = new Set(std.map((f) => f.key));
    const custom: FieldDef[] = fields
      // a custom field shadowed by a newer standard field of the same name is retired (data stays in custom)
      .filter((f) => f.object_key === o.key && !stdKeys.has(f.key))
      .map((f) => ({
        key: f.key,
        label: f.label,
        type: f.field_type,
        required: f.is_required,
        indexed: f.is_indexed,
        pii: f.is_pii,
        standard: false,
        readOnly: isComputed({ type: f.field_type }) || undefined,
        options: f.options ?? {},
        helpText: f.help_text,
        position: f.position,
        moduleKey: f.module_key,
      }));
    const layout = layoutSchema.safeParse(o.settings?.layout);
    return {
      key: o.key,
      label: o.label,
      plural: o.plural_label,
      icon: o.icon,
      isStandard: o.is_standard,
      moduleKey: o.module_key,
      fields: [...std, ...custom],
      layout: layout.success ? layout.data : null,
      validationRules: rules
        .filter((r) => r.object_key === o.key)
        .map((r) => ({ id: r.id, name: r.name, condition: r.condition, message: r.message, field: r.field_key, active: r.is_active })),
    };
  });

  const pipelines: PipelineMeta[] = pipes.map((p) => ({
    id: p.id,
    objectKey: p.object_key,
    name: p.name,
    isDefault: p.is_default,
    stages: stages.filter((s) => s.pipeline_id === p.id).map(({ pipeline_id: _p, ...s }) => s),
  }));

  return {
    tenant: { id: tenant.id, slug: tenant.slug, name: tenant.name, metaVersion: version?.meta_version ?? tenant.metaVersion, security: {
        requireMfa: version?.security?.requireMfa === true,
        ipAllowlist: Array.isArray(version?.security?.ipAllowlist) ? (version!.security!.ipAllowlist as string[]) : [],
        countries: Array.isArray(version?.security?.countries) ? (version!.security!.countries as string[]) : [],
        idleLogoutMin: typeof version?.security?.idleLogoutMin === 'number' ? (version!.security!.idleLogoutMin as number) : undefined,
      },
    },
    objects: objectMetas,
    pipelines,
    modules: modules.map((m) => ({ key: m.module_key, version: m.version, enabled: m.is_enabled })),
    automation: {
      assignment: assignment.map((r) => ({ id: r.id, objectKey: r.object_key, name: r.name, criteria: r.criteria ?? [], strategy: r.strategy, userIds: r.user_ids ?? [], teamId: r.team_id })),
      scoring: {
        rules: scoring.map((r) => ({ id: r.id, objectKey: r.object_key, name: r.name, criteria: r.criteria ?? [], points: r.points })),
        hot: Number(version?.scoring?.hot ?? 70),
        warm: Number(version?.scoring?.warm ?? 40),
      },
      approval: approval.map((r) => ({ id: r.id, objectKey: r.object_key, name: r.name, criteria: r.criteria ?? [], approverType: r.approver_type, approverId: r.approver_id, approverRole: r.approver_role })),
    },
  };
}

// ------------------------------------------------------------------------------------------------
// Principal (user + merged RBAC/ABAC permissions). Short TTL, never KV (write-quota friendly).
// ------------------------------------------------------------------------------------------------
export async function loadPrincipal(env: Env, tx: Tx, tenant: TenantInfo, meta: TenantMeta, userId: string, sessionId: string): Promise<Principal | null> {
  const cache = new EdgeCache(env);
  const key = `t:${tenant.id}:principal2:${userId}:v${tenant.metaVersion}`;
  const cached = await cache.get<Omit<Principal, 'sessionId'>>(key);
  if (cached) return { ...cached, sessionId };

  const user = await tx.one<{ id: string; email: string; full_name: string; is_owner: boolean; status: string; attributes: Record<string, unknown>; mfa: boolean; avatar_file_id: string | null }>(
    `select id, email, full_name, is_owner, status, attributes, avatar_file_id, (mfa_enabled_at is not null) as mfa from users where tenant_id = $1 and id = $2`,
    [tenant.id, userId],
  );
  if (!user) return null;
  const roles = await tx.query<{ key: string; permissions: unknown }>(
    `select r.key, r.permissions from user_roles ur join roles r on r.tenant_id = ur.tenant_id and r.id = ur.role_id
      where ur.tenant_id = $1 and ur.user_id = $2`,
    [tenant.id, userId],
  );
  const parsed: RolePermissions[] = roles.map((r) => {
    const p = rolePermissionsSchema.safeParse(r.permissions);
    return p.success ? p.data : {};
  });
  // the tenant owner can never be locked out of setup
  if (user.is_owner) parsed.push({ objects: { '*': { read: 'all', create: true, update: 'all', delete: 'all' } }, admin: ['*'] });
  // per-user grant: may create projects (and therefore reach the Projects area)
  if ((user.attributes as { canCreateProjects?: boolean } | null | undefined)?.canCreateProjects === true) parsed.push({ objects: { project: { create: true } }, apps: ['projects'] });

  const teams = await tx.query<{ team_id: string; is_lead: boolean }>(
    `select tm.team_id, (t.lead_id = $2) as is_lead from team_members tm join teams t on t.tenant_id = tm.tenant_id and t.id = tm.team_id where tm.tenant_id = $1 and tm.user_id = $2
     union select id, true from teams where tenant_id = $1 and lead_id = $2`,
    [tenant.id, userId],
  );
  const roleKeys = roles.map((r) => r.key);
  const rules = await tx.query<{ object_key: string; criteria: { field: string; op: string; value?: unknown }[]; access: 'read' | 'edit' }>(
    `select object_key, criteria, access from sharing_rules
      where tenant_id = $1 and is_active and (team_id = any($2::uuid[]) or role_key = any($3::text[]))`,
    [tenant.id, teams.map((t) => t.team_id), roleKeys],
  );
  const permissions = mergePermissions(parsed, meta.objects.map((o) => o.key).concat(['task', 'activity']));
  // being on a project's team opens Projects (projectAccess still limits it to their projects)
  if (!permissions.apps.includes('*') && !permissions.apps.includes('projects')) {
    const onTeam = await tx.one(`select 1 from project_members where tenant_id = $1 and user_id = $2 limit 1`, [tenant.id, userId]);
    if (onTeam) {
      permissions.apps = [...permissions.apps, 'projects'].sort();
      // the area came from membership, not a projects role: the nav shows only Projects, Calls and Timesheet
      permissions.projectsMemberOnly = true;
    }
  }
  const value: Omit<Principal, 'sessionId'> = {
    user: { id: user.id, email: user.email, fullName: user.full_name, isOwner: user.is_owner, status: user.status, attributes: user.attributes ?? {}, roles: roleKeys, mfaEnabled: user.mfa, avatarKey: user.avatar_file_id },
    permissions,
    teams: [...new Set(teams.map((t) => t.team_id))],
    leads: [...new Set(teams.filter((t) => t.is_lead).map((t) => t.team_id))],
    shares: rules.map((r) => ({ objectKey: r.object_key, criteria: Array.isArray(r.criteria) ? r.criteria : [], access: r.access })),
  };
  await cache.set(key, value, { ttlSeconds: 60 });
  return { ...value, sessionId };
}

export async function invalidatePrincipal(env: Env, tenant: TenantInfo, userId: string) {
  await new EdgeCache(env).delete(`t:${tenant.id}:principal2:${userId}:v${tenant.metaVersion}`);
}
