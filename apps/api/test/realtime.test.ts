import { describe, expect, it } from 'vitest';
import { room } from '../src/realtime';

describe('realtime room scoping', () => {
  it('scopes a project room by tenant and project', () => {
    expect(room('t1', 'p1')).toBe('t1:p1');
    expect(room('t2', 'p1')).toBe('t2:p1');
  });
  it('uses a tenant-wide room when no project is given', () => {
    expect(room('t1')).toBe('t1:_');
    expect(room('t1', null)).toBe('t1:_');
    expect(room('t1', undefined)).toBe('t1:_');
  });
  it('never collides across tenants', () => {
    expect(room('a', 'p')).not.toBe(room('b', 'p'));
  });
});
