/**
 * Global auto-refresh switch. When off, every polling query (refetchInterval) stops, to save
 * Worker/DB calls. The workspace default is set by an admin (stored on the tenant and delivered in
 * /me); it is mirrored to localStorage so queries can read it synchronously. A per-browser override
 * is also honoured. Toggling takes effect as pages/queries re-mount (or on reload).
 */
const KEY = 'synapse.autoRefresh';

export function autoRefreshOn(): boolean {
  try {
    const v = localStorage.getItem(KEY);
    return v === null ? true : v !== '0';
  } catch {
    return true;
  }
}

export function setAutoRefresh(on: boolean): void {
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* ignore */ }
}

/** Wrap a refetchInterval value (number, false, or a function) so it is disabled when auto-refresh is off. */
export function poll<T>(v: T): T | false {
  return autoRefreshOn() ? v : false;
}
