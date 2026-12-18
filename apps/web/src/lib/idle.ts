/**
 * Pure decision for the idle auto-logout. Keeping it side-effect-free means
 * the "when do we log out" rule can be verified without React or the DOM.
 *
 * @param now        current time (ms)
 * @param idleAt     time of the last detected user activity (ms)
 * @param startedAt  when the idle watcher started — i.e. after login (ms)
 * @param timeoutMs  idle window in ms
 * @param busy       true while any request/task is in flight (never log out mid-task)
 */
export function idleShouldLogout(now: number, idleAt: number, startedAt: number, timeoutMs: number, busy: boolean): boolean {
  if (busy) return false;
  // never log out within the first full window after the watcher starts (e.g. right after login),
  // regardless of any pre-login timestamps
  if (now - startedAt < timeoutMs) return false;
  return now - idleAt >= timeoutMs;
}
