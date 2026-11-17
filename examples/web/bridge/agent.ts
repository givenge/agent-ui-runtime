import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { RuntimeClient } from '@agent-ui-runtime/core';
import { BridgeError, checkUrl, errorCode, identifier, maxPayloadBytes, methods, record } from './protocol.js';
import type { AsyncRuntimeClient, BridgeErrorCode } from './protocol.js';

export { BridgeError } from './protocol.js';
export type { AsyncRuntimeClient } from './protocol.js';

export function connectAgent(options: { url: string; token: string }): Promise<{
  instanceId: string; client: AsyncRuntimeClient; close: () => Promise<void>;
}> {
  checkUrl(options.url);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(options.url, { maxPayload: maxPayloadBytes, perMessageDeflate: false });
    const pending = new Map<string, {
      requestId: string;
      resolve: (value: unknown) => void;
      reject: (error: BridgeError) => void;
      timer: ReturnType<typeof setTimeout>;
    }>();
    let instanceId: string | undefined;
    let closed = false;
    const timeout = setTimeout(() => fail('TIMEOUT'), 5000);
    function fail(code: BridgeErrorCode): void {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      const error = new BridgeError(code);
      reject(error);
      for (const request of pending.values()) { clearTimeout(request.timer); request.reject(error); }
      pending.clear();
      socket.close();
    }
    socket.on('open', () => socket.send(JSON.stringify({ type: 'authenticate', role: 'agent', token: options.token })));
    socket.on('error', () => fail('DISCONNECTED'));
    socket.on('close', () => fail('DISCONNECTED'));
    socket.on('message', (data, binary) => {
      if (closed) return;
      if (binary) { fail('INVALID_MESSAGE'); return; }
      let message: unknown;
      try { message = JSON.parse(data.toString()); } catch { fail('INVALID_MESSAGE'); return; }
      if (!record(message)) { fail('INVALID_MESSAGE'); return; }
      if (message.type === 'error') {
        const request = typeof message.id === 'string' ? pending.get(message.id) : undefined;
        if (request) {
          pending.delete(message.id as string);
          clearTimeout(request.timer);
          request.reject(new BridgeError(errorCode(message.code)));
        } else if (message.id === undefined) fail(errorCode(message.code));
        return;
      }
      if (!instanceId) {
        if (message.type !== 'ready' || !identifier(message.instanceId)) { fail('INVALID_MESSAGE'); return; }
        instanceId = message.instanceId;
        clearTimeout(timeout);
        const client = Object.fromEntries(methods.map((method) => [method, (request: Parameters<RuntimeClient[typeof method]>[0]) =>
          new Promise((resolveRequest, rejectRequest) => {
            if (closed || socket.readyState !== WebSocket.OPEN) { rejectRequest(new BridgeError('DISCONNECTED')); return; }
            if (request.instanceId !== instanceId) { rejectRequest(new BridgeError('STALE_INSTANCE')); return; }
            const id = randomUUID();
            let data: string;
            try { data = JSON.stringify({ type: 'request', id, method, request }); } catch { rejectRequest(new BridgeError('INVALID_MESSAGE')); return; }
            if (Buffer.byteLength(data) > maxPayloadBytes || pending.size >= 64 || socket.bufferedAmount > maxPayloadBytes * 2) {
              rejectRequest(new BridgeError('RESOURCE_LIMIT')); return;
            }
            pending.set(id, { requestId: request.requestId, resolve: resolveRequest, reject: rejectRequest,
              timer: setTimeout(() => { pending.delete(id); rejectRequest(new BridgeError('TIMEOUT')); }, 15000) });
            socket.send(data, (error) => { if (error) fail('DISCONNECTED'); });
          })])) as AsyncRuntimeClient;
        resolve({ instanceId, client, close: async () => {
          if (socket.readyState === WebSocket.CLOSED) return;
          const finished = new Promise<void>((resolveClose) => socket.once('close', () => resolveClose()));
          fail('DISCONNECTED');
          const terminate = setTimeout(() => socket.terminate(), 200);
          try { await finished; } finally { clearTimeout(terminate); }
        } });
        return;
      }
      if (message.type !== 'response' || !identifier(message.id) || !record(message.response)) { fail('INVALID_MESSAGE'); return; }
      const request = pending.get(message.id);
      if (!request) return;
      if (message.response.instanceId !== instanceId || message.response.requestId !== request.requestId) { fail('INVALID_MESSAGE'); return; }
      pending.delete(message.id);
      clearTimeout(request.timer);
      request.resolve(message.response);
    });
  });
}
