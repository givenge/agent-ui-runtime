import { StrictMode, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { createRuntime, type RuntimeClient, type Session } from '@agent-ui-runtime/core';
import { RuntimeProvider } from '@agent-ui-runtime/react';
import { DeviceManager } from '../web/src/DeviceManager.js';
import { filterDevices, type DeviceStore } from '../web/src/devices.js';
import { exact, identifier, isSession, maxPayloadBytes, methods, record } from '../web/bridge/protocol.js';
import type { DesktopHost } from './host.js';
import '../web/src/style.css';

export async function mountDesktop(host: DesktopHost, name: string) {
  let snapshot = await host.snapshot();
  const clients = new Map<string, { session: Session; client: RuntimeClient }>();
  const responses = new Map<string, Promise<void>>();
  let publishConnection = (_value: string) => {};
  const active = (session: Session) => session.expiresAt > Date.now() && [...clients.values()].some(item =>
    item.session.id === session.id && item.session.subject === session.subject && item.session.expiresAt === session.expiresAt);
  const runtime = createRuntime({
    instanceId: crypto.randomUUID(), app: { id: 'device-manager-desktop', name: `${name} 设备管理`, description: '同一 React 设备示例；本地虚构数据，原生宿主授权与确认。' },
    limits: { approvalTtlMs: 5 * 60_000, operationTtlMs: 24 * 60 * 60_000 },
    policy: session => active(session) && ['operator', 'reader'].includes(session.subject)
      ? { devices: { fields: ['filters', 'devices', 'total', 'loading', 'businessVersion'], actions: session.subject === 'operator' ? ['search', 'detail', 'delete'] : ['search', 'detail'] } } : {},
    confirm: async request => {
      const sent = responses.get(request.operationId);
      if (!sent) return false;
      try { await sent; return await host.confirm(request); }
      catch { return false; }
      finally { responses.delete(request.operationId); }
    },
  });
  const store: DeviceStore = {
    read: () => structuredClone(snapshot),
    query: async filters => filterDevices(structuredClone(snapshot.devices), filters),
    detail(id) {
      const device = snapshot.devices.find(item => item.id === id);
      if (!device) throw new Error('Device not found.');
      return { ...device };
    },
    async remove(id, expectedVersion, _key, context) {
      if (!context) throw new Error('Native operation context required.');
      const removed = await host.remove({ id, expectedVersion, context });
      snapshot = removed.snapshot;
      return removed.result;
    },
  };
  const unsubscribe = host.onMessage(message => {
    try {
      if (!record(message) || new TextEncoder().encode(JSON.stringify(message)).byteLength > maxPayloadBytes) throw new Error();
      if (message.type === 'sessions' && exact(message, ['type', 'connections']) && Array.isArray(message.connections)) {
        const next = new Map<string, { session: Session; client: RuntimeClient }>();
        for (const entry of message.connections) {
          if (!record(entry) || !exact(entry, ['connectionId', 'session']) || !identifier(entry.connectionId) || !isSession(entry.session) || next.has(entry.connectionId)) throw new Error();
          const previous = clients.get(entry.connectionId);
          if (previous && JSON.stringify(previous.session) !== JSON.stringify(entry.session)) throw new Error();
          const session = Object.freeze({ ...entry.session });
          next.set(entry.connectionId, previous ?? { session, client: runtime.connect(session) });
        }
        clients.clear();
        for (const [id, client] of next) clients.set(id, client);
        publishConnection(`${name} 宿主已连接 · ${clients.size} 个会话`);
        return;
      }
      if (message.type === 'disconnected' && exact(message, ['type'])) {
        clients.clear(); responses.clear(); publishConnection('宿主连接已断开，请重新载入'); return;
      }
      if (message.type !== 'request' || !exact(message, ['type', 'id', 'connectionId', 'instanceId', 'method', 'request'])
        || !identifier(message.id) || !identifier(message.connectionId) || message.instanceId !== runtime.instanceId
        || !methods.includes(message.method as typeof methods[number]) || !record(message.request) || message.request.instanceId !== runtime.instanceId) throw new Error();
      const connection = clients.get(message.connectionId);
      if (!connection || !active(connection.session)) throw new Error();
      const method = connection.client[message.method as keyof RuntimeClient] as (request: unknown) => ReturnType<RuntimeClient['execute']>;
      const response = method(message.request);
      const sent = host.send({ type: 'response', id: message.id, connectionId: message.connectionId, instanceId: runtime.instanceId, response });
      if (message.method === 'execute' && response.ok && response.data.operation.status === 'pending_approval') {
        responses.set(response.data.operation.id, sent);
      }
      void sent.catch(() => { clients.clear(); responses.clear(); publishConnection('宿主响应失败，请重新载入'); });
    } catch { clients.clear(); responses.clear(); publishConnection('宿主消息无效，请重新载入'); }
  });
  function App() {
    const [connection, setConnection] = useState(`${name} 宿主正在连接`);
    publishConnection = setConnection;
    return <RuntimeProvider runtime={runtime}><main>
      <header><h1>{name} 设备管理</h1><p>离线时间参考 2026-11-16 08:00（北京时间） · 本地虚构设备</p></header>
      <p role="status">{connection}</p>
      <DeviceManager runtime={runtime} store={store} removeHuman={async (id, expectedVersion) => {
        const removed = await host.removeHuman({ id, expectedVersion });
        if (!removed) return null;
        snapshot = removed.snapshot;
        return removed.result;
      }} />
    </main></RuntimeProvider>;
  }
  const root = createRoot(document.getElementById('root')!);
  flushSync(() => root.render(<StrictMode><App /></StrictMode>));
  try { await host.connect(runtime.instanceId); }
  catch { clients.clear(); publishConnection('宿主连接失败，请检查桥凭据后重新载入'); }
  window.addEventListener('pagehide', () => { unsubscribe(); clients.clear(); responses.clear(); }, { once: true });
}
