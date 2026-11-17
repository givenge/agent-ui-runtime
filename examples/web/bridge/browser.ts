/// <reference lib="dom" />
import type { Runtime, RuntimeClient, Session } from '@agent-ui-runtime/core';
import { BridgeError, checkUrl, errorCode, exact, identifier, isSession, maxPayloadBytes, methods, record } from './protocol.js';

export interface RuntimeBinding {
  close: () => void;
  isSessionActive: (session: Session) => boolean;
}

export function connectRuntime(runtime: Runtime, options: {
  url: string;
  token: string;
  onSessions?: (sessions: Session[]) => void;
  onDisconnect?: () => void;
}): Promise<RuntimeBinding> {
  checkUrl(options.url);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(options.url);
    const connections = new Map<string, { session: Session; client: RuntimeClient }>();
    let ready = false;
    let closed = false;
    function publishSessions(): void {
      try { options.onSessions?.([...connections.values()].map(({ session }) => ({ ...session }))); } catch { /* Observer errors do not alter authorization. */ }
    }
    function close(code: ConstructorParameters<typeof BridgeError>[0] = 'DISCONNECTED'): void {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      connections.clear();
      publishSessions();
      try { options.onDisconnect?.(); } catch { /* Observer errors must not leave a connection live. */ }
      if (!ready) reject(new BridgeError(code));
      socket.close();
    }
    const timeout = setTimeout(() => close('TIMEOUT'), 5000);
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({ type: 'authenticate', role: 'app', token: options.token, instanceId: runtime.instanceId }));
    });
    socket.addEventListener('close', () => close());
    socket.addEventListener('error', () => close());
    socket.addEventListener('message', (event) => {
      if (closed) return;
      if (typeof event.data !== 'string' || new TextEncoder().encode(event.data).byteLength > maxPayloadBytes) { close('INVALID_MESSAGE'); return; }
      let message: unknown;
      try { message = JSON.parse(event.data); } catch { close('INVALID_MESSAGE'); return; }
      if (!record(message)) { close('INVALID_MESSAGE'); return; }
      if (message.type === 'error') { close(errorCode(message.code)); return; }
      if (!ready) {
        if (!exact(message, ['type', 'instanceId']) || message.type !== 'ready' || message.instanceId !== runtime.instanceId) {
          close('INVALID_MESSAGE'); return;
        }
        ready = true;
        clearTimeout(timeout);
        resolve({
          close: () => close(),
          isSessionActive: (session) => !closed && session.expiresAt > Date.now() && [...connections.values()].some((connection) =>
            connection.session.id === session.id && connection.session.subject === session.subject && connection.session.expiresAt === session.expiresAt),
        });
        return;
      }
      if (message.type === 'sessions' && exact(message, ['type', 'connections']) && Array.isArray(message.connections)) {
        const next = new Map<string, { session: Session; client: RuntimeClient }>();
        for (const entry of message.connections) {
          if (!record(entry) || !exact(entry, ['connectionId', 'session']) || !identifier(entry.connectionId)
            || !isSession(entry.session) || next.has(entry.connectionId)) { close('INVALID_MESSAGE'); return; }
          const previous = connections.get(entry.connectionId);
          const session = Object.freeze({ ...entry.session });
          if (previous && (previous.session.id !== session.id || previous.session.subject !== session.subject
            || previous.session.expiresAt !== session.expiresAt)) { close('INVALID_MESSAGE'); return; }
          try { next.set(entry.connectionId, previous ?? { session, client: runtime.connect(session) }); }
          catch { close('INVALID_MESSAGE'); return; }
        }
        connections.clear();
        for (const [id, connection] of next) connections.set(id, connection);
        publishSessions();
        return;
      }
      if (message.type !== 'request' || !exact(message, ['type', 'id', 'connectionId', 'instanceId', 'method', 'request'])
        || !identifier(message.id) || !identifier(message.connectionId) || message.instanceId !== runtime.instanceId
        || !methods.includes(message.method as typeof methods[number]) || !record(message.request)
        || message.request.instanceId !== runtime.instanceId) { close('INVALID_MESSAGE'); return; }
      const connection = connections.get(message.connectionId);
      if (!connection || connection.session.expiresAt <= Date.now()) { close('SESSION_REVOKED'); return; }
      try {
        const method = connection.client[message.method as keyof RuntimeClient] as (request: unknown) => unknown;
        const response = JSON.stringify({ type: 'response', id: message.id, connectionId: message.connectionId,
          instanceId: runtime.instanceId, response: method(message.request) });
        if (new TextEncoder().encode(response).byteLength > maxPayloadBytes || socket.bufferedAmount > maxPayloadBytes * 2) {
          close('RESOURCE_LIMIT'); return;
        }
        socket.send(response);
      } catch { close('DISCONNECTED'); }
    });
  });
}
