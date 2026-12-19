import { describe, expect, it } from 'vitest';
import { portalRoleLevel } from '../src/services/portal';

// Phase 4b contract: client portal roles map onto the access levels the project services enforce.
// A regression that let client_viewer reach a 'member'-gated write (raise work / post a query) would
// break this mapping, so pin it down.
const RANK: Record<'view' | 'member' | 'manage', number> = { view: 1, member: 2, manage: 3 };

describe('client portal role → access level (Phase 4b)', () => {
  it('maps each client role to the expected level', () => {
    expect(portalRoleLevel('client_admin')).toBe('manage');
    expect(portalRoleLevel('client_collaborator')).toBe('member');
    expect(portalRoleLevel('client_viewer')).toBe('view');
  });
  it('an unknown role is treated as view-only', () => {
    expect(portalRoleLevel('something_else')).toBe('view');
  });
  it('a viewer ranks below member (so cannot raise work or post queries)', () => {
    expect(RANK[portalRoleLevel('client_viewer')]).toBeLessThan(RANK.member);
    expect(RANK[portalRoleLevel('client_collaborator')]).toBeGreaterThanOrEqual(RANK.member);
    expect(RANK[portalRoleLevel('client_admin')]).toBeGreaterThanOrEqual(RANK.manage);
  });
});
