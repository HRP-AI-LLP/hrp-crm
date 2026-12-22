import type { EffectivePermissions } from '@synapse/shared';
import { setAutoRefresh } from './autorefresh';
import { hasAdmin } from '@synapse/shared';
import { useIsFetching, useIsMutating, useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { forgetDevice } from './pwa';
import { forgetNativeToken } from './native';
import { api, onExpired, onMfaRequired, post, refreshSession, scheduleRefresh, setAccessToken, setWorkspace } from './api';
import { idleShouldLogout } from './idle';

export interface Me {
  user: { id: string; email: string; fullName: string; isOwner: boolean; roles: string[]; attributes: Record<string, unknown>; avatarUrl?: string | null; professional?: { kind: string } | null };
  impersonating?: { id: string; name: string } | null;
  tenant: { id: string; slug: string; name: string };
  permissions: EffectivePermissions;
  ui?: { autoRefresh?: boolean };
  security?: { mfaEnabled: boolean; mfaRequired: boolean; idleLogoutMin?: number | null };
}

export type LoginResult = { ok: true } | { mfaChallenge: string; emailOtp?: boolean };

interface AuthState {
  me: Me | null;
  ready: boolean;
  /** resolves with a challenge when two-factor sign-in is needed */
  login(workspace: string | null, email: string, password: string): Promise<LoginResult>;
  verifyMfa(challenge: string, code: { code?: string; recoveryCode?: string; emailCode?: string; remember?: boolean }): Promise<void>;
  /** sign in with a token issued by invite acceptance */
  adopt(accessToken: string): Promise<void>;
  reload(): Promise<void>;
  logout(): Promise<void>;
  can(area: string): boolean;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [ready, setReady] = useState(false);
  const qc = useQueryClient();
  const idleAt = useRef(Date.now());
  const busy = useIsFetching() + useIsMutating() > 0;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const loadMe = useCallback(async () => {
    const m = await api<Me>('/api/auth/me');
    setAutoRefresh(m.ui?.autoRefresh !== false);
    setMe(m);
  }, []);

  useEffect(() => {
    onExpired(() => {
      setAccessToken(null);
      setMe(null);
      qc.clear();
    });
    onMfaRequired(() => void loadMe().catch(() => undefined));
    (async () => {
      if (await refreshSession()) await loadMe().catch(() => setMe(null));
      setReady(true);
    })();
  }, [loadMe, qc]);

  const login = async (workspace: string | null, email: string, password: string): Promise<LoginResult> => {
    if (workspace) setWorkspace(workspace);
    const r = await post<{ accessToken?: string; expiresIn?: number; mfaRequired?: boolean; challenge?: string; emailOtp?: boolean }>('/api/auth/login', { email, password });
    if (r.mfaRequired && r.challenge) return { mfaChallenge: r.challenge, emailOtp: r.emailOtp };
    setAccessToken(r.accessToken!);
    if (r.expiresIn) scheduleRefresh(r.expiresIn);
    await loadMe();
    return { ok: true };
  };

  const verifyMfa = async (challenge: string, c: { code?: string; recoveryCode?: string; emailCode?: string; remember?: boolean }) => {
    const r = await post<{ accessToken: string; expiresIn?: number }>('/api/auth/mfa/verify', { challenge, ...c });
    setAccessToken(r.accessToken);
    if (r.expiresIn) scheduleRefresh(r.expiresIn);
    await loadMe();
  };

  const adopt = async (accessToken: string) => {
    setAccessToken(accessToken);
    await loadMe();
  };

  const logout = async () => {
    // this device must stop receiving the signed-out person's notifications
    await forgetDevice();
    await forgetNativeToken();
    await post('/api/auth/logout').catch(() => undefined);
    setAccessToken(null);
    setMe(null);
    qc.clear();
  };

  // Idle auto-logout: once the person has been inactive for a while and nothing is running, end the
  // session so the browser stops polling — saving database compute and Worker calls on the cloud.
  // The window is configurable via localStorage 'idle-logout-min' (default 5 minutes; 0 disables).
  useEffect(() => {
    if (!me) return;
    const override = localStorage.getItem('idle-logout-min'); // optional per-device override
    const adminMin = me.security?.idleLogoutMin; // workspace setting (Settings → Security)
    const minutes = override != null && override !== '' ? Number(override) : typeof adminMin === 'number' ? adminMin : 5;
    if (!Number.isFinite(minutes) || minutes <= 0) return;
    const timeoutMs = Math.max(1, minutes) * 60_000;
    idleAt.current = Date.now(); // start the clock fresh now (e.g. right after login), never from before
    const bump = () => {
      idleAt.current = Date.now();
    };
    // capture-phase on document so activity inside panels, dialogs and scroll containers all counts
    const events = ['mousemove', 'mousedown', 'pointerdown', 'pointermove', 'click', 'keydown', 'keypress', 'input', 'wheel', 'scroll', 'touchstart', 'touchmove'];
    for (const e of events) document.addEventListener(e, bump, { capture: true, passive: true });
    const onVisible = () => { if (document.visibilityState === 'visible') bump(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', bump);
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (busyRef.current) {
        idleAt.current = Date.now(); // a task is running — not idle
        return;
      }
      if (idleShouldLogout(Date.now(), idleAt.current, startedAt, timeoutMs, false)) {
        window.clearInterval(timer);
        void logout();
      }
    }, 15_000);
    return () => {
      window.clearInterval(timer);
      for (const e of events) document.removeEventListener(e, bump, { capture: true });
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', bump);
    };
  }, [me]);

  const can = (area: string) => !!me && hasAdmin(me.permissions, area);

  return <Ctx.Provider value={{ me, ready, login, verifyMfa, adopt, reload: loadMe, logout, can }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth outside AuthProvider');
  return v;
}
