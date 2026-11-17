import { timingSafeEqual, randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { Session } from '@agent-ui-runtime/core';
import { exact, identifier, isSession, maxPayloadBytes, methods, record } from './protocol.js';
import type { BridgeErrorCode } from './protocol.js';

export interface BridgeLimits {
  maxPayloadBytes: number;
  maxConnections: number;
  maxConnectionsPerSession: number;
  maxPendingRequests: number;
  maxRequestsPerMinute: number;
  authTimeoutMs: number;
  requestTimeoutMs: number;
}

export interface BridgeOptions {
  appToken: string;
  agents: { token: string; session: Session }[];
  allowedOrigins: string[];
  port?: number;
  limits?: Partial<BridgeLimits>;
}

type Agent = { socket: WebSocket; connectionId: string; session: Session; instanceId: string; expires: ReturnType<typeof setTimeout> };
type Pending = { agent: Agent; clientId: string; requestId: string; timer: ReturnType<typeof setTimeout> };
type Rate = { since: number; count: number };

const defaults: BridgeLimits = {
  maxPayloadBytes, maxConnections: 16, maxConnectionsPerSession: 2,
  maxPendingRequests: 64, maxRequestsPerMinute: 1200, authTimeoutMs: 5000, requestTimeoutMs: 15000,
};

function tokenEquals(expected: string, actual: unknown): boolean {
  if (typeof actual !== 'string') return false;
  const a = Buffer.from(expected), b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bytes(data: RawData): number {
  return Array.isArray(data) ? data.reduce((sum, part) => sum + part.byteLength, 0) : data.byteLength;
}

export async function createBridge(options: BridgeOptions): Promise<{
  url: string; close: () => Promise<void>; revokeSession: (id: string) => void;
}> {
  const limits = { ...defaults, ...options.limits };
  for (const limit of Object.values(limits)) if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error('Bridge limits must be positive integers.');
  const tokens = [options.appToken, ...options.agents.map((agent) => agent.token)];
  if (tokens.some((token) => typeof token !== 'string' || token.length < 32) || new Set(tokens).size !== tokens.length) {
    throw new Error('Bridge credentials must be distinct tokens of at least 32 characters.');
  }
  const credentials = options.agents.map(({ token, session }) => {
    if (!isSession(session) || session.expiresAt <= Date.now()) throw new Error('Bridge sessions must have valid identities and future expiry.');
    return { token, session: { ...session } };
  });
  if (new Set(credentials.map(({ session }) => session.id)).size !== credentials.length) throw new Error('Bridge session IDs must be unique.');
  const origins = new Set(options.allowedOrigins);
  if (origins.size === 0 || [...origins].some((origin) => {
    try { const parsed = new URL(origin); return !['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin; } catch { return true; }
  })) throw new Error('Bridge allowedOrigins must contain explicit HTTP origins.');

  let app: { socket: WebSocket; instanceId: string } | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;
  const agents = new Map<WebSocket, Agent>();
  const pending = new Map<string, Pending>();
  const revoked = new Set<string>();
  const rates = new Map<string, Rate>();
  const server = new WebSocketServer({
    host: '127.0.0.1', port: options.port ?? 0, maxPayload: limits.maxPayloadBytes, perMessageDeflate: false,
    verifyClient: ({ origin, req }, done) => {
      const allowed = req.url === '/' && (!origin || origins.has(origin));
      done(allowed, allowed ? undefined : 403);
    },
  });

  function send(socket: WebSocket, message: object): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    const data = JSON.stringify(message);
    if (Buffer.byteLength(data) > limits.maxPayloadBytes || socket.bufferedAmount > limits.maxPayloadBytes * 2) {
      detach(socket, 'RESOURCE_LIMIT');
      socket.terminate();
      return false;
    }
    socket.send(data);
    return true;
  }
  function error(socket: WebSocket, code: BridgeErrorCode, id?: string): void {
    send(socket, { type: 'error', code, ...(id === undefined ? {} : { id }) });
  }
  function stop(socket: WebSocket, code: BridgeErrorCode): void {
    detach(socket, code);
    error(socket, code);
    socket.close(1008, code);
    const terminate = setTimeout(() => socket.terminate(), 200);
    terminate.unref();
    socket.once('close', () => clearTimeout(terminate));
  }
  function notifySessions(): void {
    if (app) send(app.socket, { type: 'sessions', connections: [...agents.values()].map(({ connectionId, session }) => ({ connectionId, session })) });
  }
  function clearRequests(agent: Agent, code: BridgeErrorCode): void {
    for (const [id, request] of pending) if (request.agent === agent) {
      clearTimeout(request.timer);
      pending.delete(id);
      error(agent.socket, code, request.clientId);
    }
  }
  function removeAgent(agent: Agent, code: BridgeErrorCode): void {
    if (!agents.delete(agent.socket)) return;
    clearTimeout(agent.expires);
    clearRequests(agent, code);
    notifySessions();
  }
  function disconnectAgents(code: BridgeErrorCode): void {
    for (const agent of [...agents.values()]) {
      removeAgent(agent, code);
      stop(agent.socket, code);
    }
  }
  function detach(socket: WebSocket, code: BridgeErrorCode): void {
    const agent = agents.get(socket);
    if (agent) removeAgent(agent, code);
    if (app?.socket === socket) { app = undefined; disconnectAgents(code); }
  }
  function limitRate(rate: Rate): boolean {
    const now = Date.now();
    if (now - rate.since >= 60000) { rate.since = now; rate.count = 0; }
    return ++rate.count <= limits.maxRequestsPerMinute;
  }

  server.on('connection', (socket, request) => {
    if (closed || server.clients.size > limits.maxConnections) { stop(socket, 'RESOURCE_LIMIT'); return; }
    let authenticated = false;
    const rate: Rate = { since: Date.now(), count: 0 };
    const timeout = setTimeout(() => stop(socket, 'AUTH_FAILED'), limits.authTimeoutMs);
    socket.on('error', () => detach(socket, 'DISCONNECTED'));
    socket.on('close', () => {
      clearTimeout(timeout);
      const agent = agents.get(socket);
      if (agent) removeAgent(agent, 'DISCONNECTED');
      if (app?.socket === socket) { app = undefined; disconnectAgents('DISCONNECTED'); }
    });
    socket.on('message', (data, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const boundAgent = agents.get(socket);
      const sessionRate = boundAgent ? rates.get(boundAgent.session.id)! : rate;
      if (!limitRate(sessionRate)) { if (boundAgent) removeAgent(boundAgent, 'RATE_LIMITED'); stop(socket, 'RATE_LIMITED'); return; }
      if (binary || bytes(data) > limits.maxPayloadBytes) { stop(socket, 'INVALID_MESSAGE'); return; }
      let message: unknown;
      try { message = JSON.parse(data.toString()); } catch { stop(socket, 'INVALID_MESSAGE'); return; }
      if (!record(message)) { stop(socket, 'INVALID_MESSAGE'); return; }
      if (!authenticated) {
        if (message.type !== 'authenticate') { stop(socket, 'AUTH_FAILED'); return; }
        if (message.role === 'app' && exact(message, ['type', 'role', 'token', 'instanceId'])
          && request.headers.origin && origins.has(request.headers.origin)
          && tokenEquals(options.appToken, message.token) && identifier(message.instanceId)) {
          if (app) { const previous = app; app = undefined; disconnectAgents('STALE_INSTANCE'); stop(previous.socket, 'STALE_INSTANCE'); }
          authenticated = true;
          clearTimeout(timeout);
          app = { socket, instanceId: message.instanceId };
          send(socket, { type: 'ready', instanceId: app.instanceId });
          notifySessions();
          return;
        }
        if (message.role === 'agent' && exact(message, ['type', 'role', 'token'])) {
          const credential = credentials.find(({ token }) => tokenEquals(token, message.token));
          if (!credential) { stop(socket, 'AUTH_FAILED'); return; }
          if (revoked.has(credential.session.id) || credential.session.expiresAt <= Date.now()) { stop(socket, 'SESSION_REVOKED'); return; }
          if (!app) { stop(socket, 'APP_UNAVAILABLE'); return; }
          if ([...agents.values()].filter(({ session }) => session.id === credential.session.id).length >= limits.maxConnectionsPerSession) {
            stop(socket, 'RESOURCE_LIMIT'); return;
          }
          authenticated = true;
          clearTimeout(timeout);
          const agent: Agent = {
            socket, connectionId: randomUUID(), session: credential.session, instanceId: app.instanceId,
            expires: setTimeout(expire, Math.min(credential.session.expiresAt - Date.now(), 2 ** 31 - 1)),
          };
          function expire(): void {
            const remaining = credential!.session.expiresAt - Date.now();
            if (remaining > 0) { agent.expires = setTimeout(expire, Math.min(remaining, 2 ** 31 - 1)); return; }
            stop(socket, 'SESSION_REVOKED');
          }
          agents.set(socket, agent);
          if (!rates.has(agent.session.id)) rates.set(agent.session.id, { since: Date.now(), count: 0 });
          notifySessions();
          send(socket, { type: 'ready', instanceId: agent.instanceId });
          return;
        }
        stop(socket, 'AUTH_FAILED'); return;
      }

      if (boundAgent) {
        if (boundAgent.session.expiresAt <= Date.now() || revoked.has(boundAgent.session.id)) {
          removeAgent(boundAgent, 'SESSION_REVOKED'); stop(socket, 'SESSION_REVOKED'); return;
        }
        if (!exact(message, ['type', 'id', 'method', 'request']) || message.type !== 'request' || !identifier(message.id)
          || !methods.includes(message.method as typeof methods[number]) || !record(message.request) || !identifier(message.request.requestId)) {
          stop(socket, 'INVALID_MESSAGE'); return;
        }
        if (!app || app.instanceId !== boundAgent.instanceId || message.request.instanceId !== boundAgent.instanceId) {
          error(socket, 'STALE_INSTANCE', message.id); return;
        }
        if (pending.size >= limits.maxPendingRequests || [...pending.values()].some((item) => item.agent === boundAgent && item.clientId === message.id)) {
          error(socket, 'RESOURCE_LIMIT', message.id); return;
        }
        const id = randomUUID();
        const clientId = message.id;
        pending.set(id, { agent: boundAgent, clientId, requestId: message.request.requestId, timer: setTimeout(() => {
          pending.delete(id);
          error(socket, 'TIMEOUT', clientId);
        }, limits.requestTimeoutMs) });
        if (!send(app.socket, { type: 'request', id, connectionId: boundAgent.connectionId,
          instanceId: boundAgent.instanceId, method: message.method, request: message.request })) {
          clearRequests(boundAgent, 'DISCONNECTED');
        }
        return;
      }
      if (app?.socket !== socket) { stop(socket, 'STALE_INSTANCE'); return; }
      if (!exact(message, ['type', 'id', 'connectionId', 'instanceId', 'response']) || message.type !== 'response'
        || !identifier(message.id) || !record(message.response)) { stop(socket, 'INVALID_MESSAGE'); return; }
      const requestPending = pending.get(message.id);
      if (!requestPending) return; // A timed-out request can still finish; never retry it.
      if (message.connectionId !== requestPending.agent.connectionId || message.instanceId !== requestPending.agent.instanceId
        || message.response.instanceId !== requestPending.agent.instanceId || message.response.requestId !== requestPending.requestId) {
        app = undefined;
        disconnectAgents('INVALID_MESSAGE');
        stop(socket, 'INVALID_MESSAGE');
        return;
      }
      pending.delete(message.id);
      clearTimeout(requestPending.timer);
      send(requestPending.agent.socket, { type: 'response', id: requestPending.clientId, response: message.response });
    });
  });

  await new Promise<void>((resolve, reject) => { server.once('listening', resolve); server.once('error', reject); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Bridge did not obtain a loopback address.');
  return {
    url: `ws://127.0.0.1:${address.port}/`,
    revokeSession(id) {
      if (!credentials.some(({ session }) => session.id === id)) return;
      revoked.add(id);
      for (const agent of [...agents.values()]) if (agent.session.id === id) { removeAgent(agent, 'SESSION_REVOKED'); stop(agent.socket, 'SESSION_REVOKED'); }
    },
    close() {
      if (closing) return closing;
      closed = true;
      disconnectAgents('DISCONNECTED');
      for (const socket of server.clients) stop(socket, 'DISCONNECTED');
      app = undefined;
      closing = new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      return closing;
    },
  };
}
