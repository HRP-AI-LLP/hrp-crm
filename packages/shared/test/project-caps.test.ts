import { describe, expect, it } from 'vitest';
import { DEFAULT_ROLE_CAPS, PROJECT_CAPS, defaultCapsForLevel, hasCap, resolveRoleCaps } from '../src/project-caps';

const VALID = new Set<string>(PROJECT_CAPS as readonly string[]);

describe('project capabilities', () => {
  it('managers (by level) get every capability', () => {
    expect(defaultCapsForLevel('manager')).toEqual([...PROJECT_CAPS]);
    expect(hasCap(defaultCapsForLevel('manager'), 'review.approve')).toBe(true);
  });

  it('viewers can only comment', () => {
    expect(defaultCapsForLevel('viewer')).toEqual(['item.comment']);
    expect(hasCap(defaultCapsForLevel('viewer'), 'story.create')).toBe(false);
  });

  it('a trainee can file bugs/tasks/subtasks but not stories, epics, sprints or approvals', () => {
    const caps = resolveRoleCaps('junior_developer', 'member');
    expect(hasCap(caps, 'bug.create')).toBe(true);
    expect(hasCap(caps, 'task.create')).toBe(true);
    expect(hasCap(caps, 'subtask.create')).toBe(true);
    expect(hasCap(caps, 'story.create')).toBe(false);
    expect(hasCap(caps, 'epic.create')).toBe(false);
    expect(hasCap(caps, 'sprint.manage')).toBe(false);
    expect(hasCap(caps, 'review.approve')).toBe(false);
  });

  it('a senior engineer adds features but still not epics/sprints/approval', () => {
    const caps = resolveRoleCaps('senior_developer', 'member');
    expect(hasCap(caps, 'feature.create')).toBe(true);
    expect(hasCap(caps, 'story.delete')).toBe(true);
    expect(hasCap(caps, 'epic.create')).toBe(false);
    expect(hasCap(caps, 'sprint.manage')).toBe(false);
    expect(hasCap(caps, 'review.approve')).toBe(false);
  });

  it('a project manager role resolves to every capability', () => {
    expect(resolveRoleCaps('project_manager', 'member')).toEqual([...PROJECT_CAPS]);
  });

  it('an explicit override wins and drops unknown caps', () => {
    expect(resolveRoleCaps('junior_developer', 'member', ['review.approve'])).toEqual(['review.approve']);
    expect(resolveRoleCaps(null, 'member', ['not.a.cap', 'bug.create'])).toEqual(['bug.create']);
  });

  it('an unknown role falls back to its access level', () => {
    expect(resolveRoleCaps('made_up', 'manager')).toEqual([...PROJECT_CAPS]);
    expect(resolveRoleCaps('made_up', 'viewer')).toEqual(['item.comment']);
  });

  it('every built-in role default references only valid capabilities', () => {
    for (const [role, caps] of Object.entries(DEFAULT_ROLE_CAPS)) {
      for (const cap of caps) expect(VALID.has(cap), `${role}:${cap}`).toBe(true);
    }
  });
});
