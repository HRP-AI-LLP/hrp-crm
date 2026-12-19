/**
 * Live updates over a WebSocket. Opens one socket per project room and calls `onEvent(topic)` when
 * the server signals a change (board move, pipeline stage, code review). Best-effort: if the socket
 * can't connect the UI falls back to its existing polling. Reconnects with backoff and re-reads the
 * access token on each attempt (so a refreshed token is used).
 */
import { useEffect, useRef } from 'react';
import { getAccessToken, getWorkspace } from './api';

export function useRealtime(projectId: string | null | undefined, onEvent: (topic: string, msg: Record<string, unknown>) => void): void {
  const cb = useRef(onEvent);
  cb.current = onEvent;
  useEffect(() => {
    if (!projectId || typeof WebSocket === 'undefined') return;
    let socket: WebSocket | null = null;
    let closed = false;
    let ping: ReturnType<typeof setInterval> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      const token = getAccessToken();
      if (!token) {
        retry = setTimeout(connect, 2000); // not signed in yet; try again shortly
        return;
      }
      const qs = new URLSearchParams({ t: token, project: projectId });
      const ws = getWorkspace();
      if (ws) qs.set('tenant', ws);
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      try {
        socket = new WebSocket(`${proto}://${location.host}/api/public/realtime?${qs.toString()}`);
      } catch {
        retry = setTimeout(connect, 3000);
        return;
      }
      socket.onopen = () => {
        ping = setInterval(() => {
          try {
            socket?.send('ping');
          } catch {
            /* ignore */
          }
        }, 25000);
      };
      socket.onmessage = (e) => {
        try {
          const m = JSON.parse(typeof e.data === 'string' ? e.data : '') as Record<string, unknown>;
          if (m && typeof m.topic === 'string') cb.current(m.topic, m);
        } catch {
          /* ignore malformed frames */
        }
      };
      socket.onclose = () => {
        if (ping) clearInterval(ping);
        if (!closed) retry = setTimeout(connect, 3000);
      };
      socket.onerror = () => {
        try {
          socket?.close();
        } catch {
          /* ignore */
        }
      };
    };
    connect();
    return () => {
      closed = true;
      if (ping) clearInterval(ping);
      if (retry) clearTimeout(retry);
      try {
        socket?.close();
      } catch {
        /* ignore */
      }
    };
  }, [projectId]);
}
