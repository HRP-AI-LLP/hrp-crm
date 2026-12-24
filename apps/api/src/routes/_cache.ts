import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { EdgeCache } from '../lib/cache';

/**
 * Cache an expensive tenant-scoped GET (report / analytics / dashboard) at the edge (isolate memory +
 * Cloudflare Cache API; KV too when `kv` is set). Keyed by tenant + path + query — plus the signed-in
 * user when `userScoped` is set, so per-user data never leaks across users. Short TTL only, with no
 * explicit invalidation, so use it for read-heavy data that tolerates a little staleness.
 */
export function reportCache<T>(
  c: Context<AppEnv>,
  ttlSeconds: number,
  load: () => Promise<T>,
  opts: { userScoped?: boolean; kv?: boolean } = {},
): Promise<T> {
  const url = new URL(c.req.url);
  const disc = `${url.pathname}${url.search}${opts.userScoped ? `|u:${c.var.principal.user.id}` : ''}`;
  return new EdgeCache(c.env).getOrLoad(`t:${c.var.tenant.id}:rpt:${disc}`, { ttlSeconds, kv: opts.kv ?? false }, load);
}
