/**
 * Real-time fan-out over a Durable Object. Clients open a WebSocket per project room; the server
 * publishes small "something changed" signals (topic + ids, no sensitive payload) and clients
 * refresh. Replaces/augments polling for boards, pipelines and code reviews.
 *
 * The DO uses hibernatable WebSockets (no compute while idle). Auth happens in the connect handler
 * (a valid access token for the tenant); the room name is scoped by tenant so events never cross
 * tenants.
 */
import type { Context } from 'hono';
import type { AppEnv, Env } from './env';
import { verifyAccessToken } from './lib/jwt';
import { resolveTenant } from './services/tenancy';

export const room = (tenantId: string, projectId?: string | null) => (projectId ? `${tenantId}:${projectId}` : `${tenantId}:_`);

/** Broadcast a signal to a room. Best-effort — never throws into the caller. */
export async function publish(env: Env, roomName: string, msg: Record<string, unknown>): Promise<void> {
  if (!env.REALTIME) return;
  try {
    const stub = env.REALTIME.get(env.REALTIME.idFromName(roomName));
    await stub.fetch('https://do.realtime/publish', { method: 'POST', body: JSON.stringify({ ...msg, at: Date.now() }) });
  } catch {
    /* realtime is best-effort; the UI still has polling */
  }
}

/** Convenience: publish a topic to a project room. */
export const publishProject = (env: Env, tenantId: string, projectId: string, topic: string, extra: Record<string, unknown> = {}) =>
  publish(env, room(tenantId, projectId), { topic, projectId, ...extra });

/** WebSocket connect handler, mounted at /api/public/realtime (auth via ?t=<accessToken>). */
export async function realtimeConnect(c: Context<AppEnv>): Promise<Response> {
  if (!c.env.REALTIME) return c.text('realtime unavailable', 503);
  if (c.req.header('upgrade')?.toLowerCase() !== 'websocket') return c.text('expected a websocket', 426);
  const tenant = await resolveTenant(c.env, c.var.db, new URL(c.req.url).host, c.req.header('x-tenant') ?? c.req.query('tenant') ?? null);
  if (!tenant) return c.text('unknown tenant', 404);
  const token = c.req.query('t') ?? '';
  try {
    await verifyAccessToken(c.env.JWT_SECRET, token, tenant.id);
  } catch {
    return c.text('unauthorized', 401);
  }
  const project = c.req.query('project') ?? null;
  const stub = c.env.REALTIME.get(c.env.REALTIME.idFromName(room(tenant.id, project)));
  return stub.fetch(c.req.raw);
}

/** The Durable Object that holds the sockets for one room and broadcasts to them. */
export class Realtime {
  private state: DurableObjectState;
  constructor(state: DurableObjectState, _env: Env) {
    this.state = state;
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.endsWith('/publish')) {
      const body = await req.text();
      for (const ws of this.state.getWebSockets()) {
        try {
          ws.send(body);
        } catch {
          /* drop a dead socket silently */
        }
      }
      return new Response('ok');
    }
    if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return new Response('expected a websocket', { status: 426 });
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server); // hibernatable
    return new Response(null, { status: 101, webSocket: client });
  }

  // client → server messages are only keep-alive pings; echo nothing else
  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        /* ignore */
      }
    }
  }
  webSocketClose(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
  webSocketError(): void {
    /* nothing to do; the socket is dropped */
  }
}
