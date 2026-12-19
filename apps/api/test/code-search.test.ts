import { describe, expect, it } from 'vitest';
import { isIndexablePath } from '../src/services/code-search';

describe('code search — indexable path filter', () => {
  it('includes common source files', () => {
    for (const p of ['src/app.ts', 'apps/web/src/main.tsx', 'services/pay.py', 'lib/util.go', 'README.md', 'schema.sql']) {
      expect(isIndexablePath(p, 1000), p).toBe(true);
    }
  });
  it('skips vendored / build output', () => {
    for (const p of ['node_modules/x/index.js', 'dist/bundle.js', 'coverage/lcov.js', '.next/server/x.js', 'vendor/pkg/a.go']) {
      expect(isIndexablePath(p, 1000), p).toBe(false);
    }
  });
  it('skips non-source and oversized files', () => {
    expect(isIndexablePath('assets/logo.png', 1000)).toBe(false);
    expect(isIndexablePath('data/dump.bin', 1000)).toBe(false);
    expect(isIndexablePath('src/huge.ts', 500_000)).toBe(false);
  });
});
