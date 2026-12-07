/**
 * "View as" (impersonation) helpers shared by the auth middleware and the control routes.
 * An impersonation is anchored to the admin's session family, so it survives token refresh and ends
 * when the admin signs out; it is time-limited and recorded in the impersonations table for audit.
 */
import type { Tx } from '../lib/db';

export const IMPERSONATION_TTL_MIN = 60;

export type ActiveImpersonation = { id: string; target_kind: 'user' | 'portal'; target_user_id: string | null; target_portal_user_id: string | null };

/** The live impersonation for an admin's session (by its family), if any. */
export async function activeImpersonation(tx: Tx, tenantId: string, adminSessionId: string): Promise<ActiveImpersonation | null> {
  return tx.one<ActiveImpersonation>(
    `select i.id, i.target_kind, i.target_user_id, i.target_portal_user_id
       from impersonations i
      where i.tenant_id = $1 and i.ended_at is null and i.expires_at > now()
        and i.admin_session_family = (select family_id from sessions where tenant_id = $1 and id = $2::uuid)
      order by i.started_at desc limit 1`,
    [tenantId, adminSessionId],
  );
}

/** End any live impersonation for this admin session (the "Exit view as" action, and on sign-out). */
export async function endActiveImpersonation(tx: Tx, tenantId: string, adminSessionId: string) {
  await tx.query(
    `update impersonations set ended_at = now()
       where tenant_id = $1 and ended_at is null
         and admin_session_family = (select family_id from sessions where tenant_id = $1 and id = $2::uuid)`,
    [tenantId, adminSessionId],
  );
}
