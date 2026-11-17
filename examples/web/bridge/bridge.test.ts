import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createRuntime } from '@agent-ui-runtime/core';
import type { QueryRequest, Response, Session } from '@agent-ui-runtime/core';
import { connectAgent } from './agent.js';
import { connectRuntime } from './browser.js';
import type { RuntimeBinding } from './browser.js';
import { createBridge } from './server.js';
import type { BridgeOptions } from './server.js';

const origin = 'http://127.0.0.1:5173';
const appToken = 'app-'.padEnd(64, 'a');
const operatorToken = 'operator-'.padEnd(64, 'b');
const readerToken = 'reader-'.padEnd(64, 'c');
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  vi.unstubAllGlobals();
});

function request(instanceId: string) {
  return { protocolVersion: '0.1' as const, instanceId, requestId: randomUUID() };
}
function data<T>(response: Response<T>): T {
  if (!response.ok) throw new Error(response.error.code);
  return response.data;
}
async function setup(extra: Partial<BridgeOptions> = {}) {
  const operator: Session = { id: 'operator-session', subject: 'operator', expiresAt: Date.now() + 60000 };
  const reader: Session = { id: 'reader-session', subject: 'reader', expiresAt: Date.now() + 60000 };
  const bridge = await createBridge({ appToken, allowedOrigins: [origin], agents: [
    { token: operatorToken, session: operator }, { token: readerToken, session: reader },
  ], ...extra });
  cleanups.push(bridge.close);
  return { ...bridge, operator, reader };
}

async function raw(url: string, browserOrigin?: string) {
  const socket = new WebSocket(url, browserOrigin === undefined ? {} : { origin: browserOrigin });
  const messages: Record<string, unknown>[] = [];
  socket.on('message', (value) => messages.push(JSON.parse(value.toString()) as Record<string, unknown>));
  socket.on('error', () => {});
  cleanups.push(() => socket.terminate());
  await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
  return { socket, messages, send: (value: unknown) => socket.send(JSON.stringify(value)) };
}
type RawPeer = Awaited<ReturnType<typeof raw>>;
async function next(peer: RawPeer, type: string) {
  await vi.waitFor(() => expect(peer.messages.some((message) => message.type === type)).toBe(true));
  return peer.messages.splice(peer.messages.findIndex((message) => message.type === type), 1)[0]!;
}
async function rawApp(url: string, instanceId = randomUUID()) {
  const peer = await raw(url, origin);
  peer.send({ type: 'authenticate', role: 'app', token: appToken, instanceId });
  await next(peer, 'ready');
  return { ...peer, instanceId };
}
async function agent(url: string, token = operatorToken) {
  const client = await connectAgent({ url, token });
  cleanups.push(client.close);
  return client;
}
async function app(url: string, confirm?: () => Promise<boolean>) {
  vi.stubGlobal('WebSocket', class BrowserSocket extends WebSocket {
    constructor(url: string) { super(url, { origin }); }
  });
  let binding: RuntimeBinding | undefined;
  const handler = vi.fn(() => ({ deleted: true }));
  const disconnected = vi.fn();
  const runtime = createRuntime({ instanceId: randomUUID(), app: { id: 'demo', name: 'Bridge test' },
    policy: (session) => binding?.isSessionActive(session) ? { device: {
      fields: session.subject === 'operator' ? ['name', 'secret'] : ['name'],
      actions: session.subject === 'operator' ? ['identity', 'delete'] : ['identity'],
    } } : {},
    ...(confirm ? { confirm } : {}),
  });
  const node = runtime.registerNode({ id: 'device', role: 'device', description: 'A device', state: { name: 'WJ', secret: 'hidden' }, actions: [
    { id: 'identity', description: 'Read your identity', inputSchema: { type: 'object', additionalProperties: false },
      resultSchema: { type: 'string' }, sideEffect: false, handler: (_params, context) => context.session.subject },
    { id: 'delete', description: 'Delete device', inputSchema: { type: 'object', additionalProperties: false },
      resultSchema: { type: 'object', properties: { deleted: { type: 'boolean' } }, required: ['deleted'], additionalProperties: false },
      sideEffect: true, requiresApproval: true, handler },
  ] });
  binding = await connectRuntime(runtime, { url, token: appToken, onDisconnect: disconnected });
  cleanups.push(binding.close);
  return { runtime, node, binding, handler, disconnected };
}

describe('authenticated loopback bridge', () => {
  it('rejects session expiry values that Core cannot bind', async () => {
    for (const expiresAt of [Date.now() + 60000.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(createBridge({ appToken, allowedOrigins: [origin],
        agents: [{ token: operatorToken, session: { id: 'bad', subject: 'operator', expiresAt } }],
      })).rejects.toThrow('Bridge sessions must have valid identities');
    }
  });

  it('rejects unauthenticated peers, wrong credentials, browser Origin, and self-assigned sessions', async () => {
    const bridge = await setup({ limits: { authTimeoutMs: 40 } });
    await expect(connectAgent({ url: bridge.url, token: 'wrong'.padEnd(64, 'x') })).rejects.toMatchObject({ code: 'AUTH_FAILED' });
    await expect(connectAgent({ url: bridge.url, token: operatorToken })).rejects.toMatchObject({ code: 'APP_UNAVAILABLE' });
    await expect(raw(bridge.url, 'https://untrusted.example')).rejects.toThrow('403');
    const forged = await raw(bridge.url);
    forged.send({ type: 'authenticate', role: 'agent', token: operatorToken, session: bridge.operator });
    expect(await next(forged, 'error')).toMatchObject({ code: 'AUTH_FAILED' });
    const missingOrigin = await raw(bridge.url);
    missingOrigin.send({ type: 'authenticate', role: 'app', token: appToken, instanceId: 'app' });
    expect(await next(missingOrigin, 'error')).toMatchObject({ code: 'AUTH_FAILED' });
    const badApp = await raw(bridge.url, origin);
    badApp.send({ type: 'authenticate', role: 'app', token: operatorToken, instanceId: 'app' });
    expect(await next(badApp, 'error')).toMatchObject({ code: 'AUTH_FAILED' });
    const idle = await raw(bridge.url);
    expect(await next(idle, 'error')).toMatchObject({ code: 'AUTH_FAILED' });
  });

  it('binds each authenticated session and only exposes its scoped data and operations', async () => {
    const bridge = await setup();
    const page = await app(bridge.url);
    const operator = await agent(bridge.url);
    const reader = await agent(bridge.url, readerToken);
    expect(operator.instanceId).toBe(page.runtime.instanceId);
    expect(data(await operator.client.query(request(operator.instanceId))).nodes[0]!.state).toEqual({ name: 'WJ', secret: 'hidden' });
    expect(data(await reader.client.query(request(reader.instanceId))).nodes[0]!.state).toEqual({ name: 'WJ' });
    expect(await reader.client.query({ ...request(reader.instanceId), session: bridge.operator } as QueryRequest))
      .toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    const operation = data(await operator.client.execute({ ...request(operator.instanceId), nodeId: 'device', nodeInstanceId: page.node.instanceId,
      actionId: 'identity', params: {} })).operation;
    await vi.waitFor(async () => expect(data(await operator.client.getOperation({ ...request(operator.instanceId), operationId: operation.id })).operation)
      .toMatchObject({ status: 'succeeded', result: 'operator' }));
    expect(await reader.client.getOperation({ ...request(reader.instanceId), operationId: operation.id }))
      .toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await reader.client.execute({ ...request(reader.instanceId), nodeId: 'device', nodeInstanceId: 'old-node-instance', actionId: 'identity', params: {} }))
      .toMatchObject({ ok: false, error: { code: 'STALE_INSTANCE' } });
    await expect(operator.client.query(request('other-window'))).rejects.toMatchObject({ code: 'STALE_INSTANCE' });
    const rawAgent = await raw(bridge.url);
    rawAgent.send({ type: 'authenticate', role: 'agent', token: operatorToken });
    await next(rawAgent, 'ready');
    rawAgent.send({ type: 'request', id: 'bad-instance', method: 'query', request: request('other-window') });
    expect(await next(rawAgent, 'error')).toMatchObject({ code: 'STALE_INSTANCE', id: 'bad-instance' });
  });

  it.each(['disconnect', 'revoke'] as const)('revokes pending approval after agent %s', async (mode) => {
    const bridge = await setup();
    let decide!: (value: boolean) => void;
    const page = await app(bridge.url, () => new Promise((resolve) => { decide = resolve; }));
    const connection = await agent(bridge.url);
    const operation = data(await connection.client.execute({ ...request(connection.instanceId), nodeId: 'device', nodeInstanceId: page.node.instanceId,
      actionId: 'delete', params: {}, expectedRevision: page.runtime.revision, idempotencyKey: 'delete-once' })).operation;
    expect(operation.status).toBe('pending_approval');
    await vi.waitFor(() => expect(decide).toBeTypeOf('function'));
    if (mode === 'disconnect') await connection.close(); else bridge.revokeSession(bridge.operator.id);
    await vi.waitFor(() => expect(page.binding.isSessionActive(bridge.operator)).toBe(false));
    decide(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(page.handler).not.toHaveBeenCalled();
    if (mode === 'revoke') await expect(connectAgent({ url: bridge.url, token: operatorToken })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    else {
      const reconnected = await agent(bridge.url);
      expect(data(await reconnected.client.getOperation({ ...request(reconnected.instanceId), operationId: operation.id })).operation)
        .toMatchObject({ status: 'failed', error: { code: 'FORBIDDEN' } });
    }
  });

  it('expires connected sessions and rejects expired credentials', async () => {
    const session: Session = { id: 'short', subject: 'operator', expiresAt: Date.now() + 250 };
    const bridge = await setup({ agents: [{ token: operatorToken, session }] });
    const page = await app(bridge.url);
    await agent(bridge.url);
    await vi.waitFor(() => expect(page.binding.isSessionActive(session)).toBe(true));
    await vi.waitFor(() => expect(page.binding.isSessionActive(session)).toBe(false));
    await expect(connectAgent({ url: bridge.url, token: operatorToken })).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
  });

  it('rejects in-flight requests on app disconnect without inventing a business failure or retrying', async () => {
    const bridge = await setup();
    const page = await rawApp(bridge.url);
    const connection = await agent(bridge.url);
    const pending = connection.client.execute({ ...request(connection.instanceId), nodeId: 'device', nodeInstanceId: 'node', actionId: 'delete',
      params: {}, expectedRevision: 1, idempotencyKey: 'one' });
    const failed = expect(pending).rejects.toMatchObject({ name: 'BridgeError', code: 'DISCONNECTED' });
    await next(page, 'request');
    page.socket.close();
    await failed;
    expect(page.messages.filter((message) => message.type === 'request')).toHaveLength(0);
  });

  it('drops old requests and connections on app replacement and boots a fresh instance', async () => {
    const bridge = await setup();
    const old = await rawApp(bridge.url);
    const connection = await agent(bridge.url);
    const pending = connection.client.query(request(connection.instanceId));
    const failed = expect(pending).rejects.toMatchObject({ code: 'STALE_INSTANCE' });
    await next(old, 'request');
    const replacement = await rawApp(bridge.url);
    await failed;
    const fresh = await agent(bridge.url);
    expect(fresh.instanceId).toBe(replacement.instanceId);
    expect(fresh.instanceId).not.toBe(connection.instanceId);
  });

  it.each(['connectionId', 'instanceId', 'requestId'] as const)('rejects responses with a mismatched %s', async (field) => {
    const bridge = await setup();
    const page = await rawApp(bridge.url);
    const connection = await agent(bridge.url);
    const pending = connection.client.query(request(connection.instanceId));
    const failed = expect(pending).rejects.toMatchObject({ code: 'INVALID_MESSAGE' });
    const message = await next(page, 'request');
    const base = message.request as ReturnType<typeof request>;
    page.send({ type: 'response', id: message.id,
      connectionId: field === 'connectionId' ? 'another-session' : message.connectionId,
      instanceId: field === 'instanceId' ? 'another-window' : message.instanceId,
      response: { ...base, requestId: field === 'requestId' ? 'another-request' : base.requestId, revision: 0, ok: true, data: { nodes: [] } },
    });
    await failed;
  });

  it('enforces pending request limits and reports a transport timeout', async () => {
    const bridge = await setup({ limits: { maxPendingRequests: 1, requestTimeoutMs: 150 } });
    const page = await rawApp(bridge.url);
    const connection = await agent(bridge.url);
    const first = connection.client.query(request(connection.instanceId));
    const timedOut = expect(first).rejects.toMatchObject({ code: 'TIMEOUT' });
    await next(page, 'request');
    await expect(connection.client.query(request(connection.instanceId))).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    await timedOut;
  });

  it('enforces payload limits before parsing and rate limits across session reconnects', async () => {
    const bridge = await setup({ limits: { maxPayloadBytes: 2048, maxRequestsPerMinute: 1 } });
    await rawApp(bridge.url);
    const large = await raw(bridge.url);
    const closed = new Promise<number>((resolve) => large.socket.once('close', (code) => resolve(code)));
    large.socket.send('['.padEnd(2049, 'x'));
    expect(await closed).toBe(1009);
    const connection = await raw(bridge.url);
    connection.send({ type: 'authenticate', role: 'agent', token: operatorToken });
    const bootstrap = await next(connection, 'ready');
    connection.send({ type: 'request', id: 'one', method: 'query', request: request(String(bootstrap.instanceId)) });
    connection.send({ type: 'request', id: 'two', method: 'query', request: request(String(bootstrap.instanceId)) });
    expect(await next(connection, 'error')).toMatchObject({ code: 'RATE_LIMITED' });
    const reconnected = await raw(bridge.url);
    reconnected.send({ type: 'authenticate', role: 'agent', token: operatorToken });
    await next(reconnected, 'ready');
    reconnected.send({ type: 'request', id: 'three', method: 'query', request: request(String(bootstrap.instanceId)) });
    expect(await next(reconnected, 'error')).toMatchObject({ code: 'RATE_LIMITED' });
  });

  it('limits concurrent connections per session', async () => {
    const bridge = await setup({ limits: { maxConnectionsPerSession: 1 } });
    await rawApp(bridge.url);
    await agent(bridge.url);
    await expect(connectAgent({ url: bridge.url, token: operatorToken })).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
    await agent(bridge.url, readerToken);
  });

  it('limits concurrent connections globally', async () => {
    const bridge = await setup({ limits: { maxConnections: 3 } });
    await rawApp(bridge.url);
    await agent(bridge.url);
    await agent(bridge.url, readerToken);
    await expect(connectAgent({ url: bridge.url, token: readerToken })).rejects.toMatchObject({ code: 'RESOURCE_LIMIT' });
  });

  it('clears browser authorization and reports disconnection on shutdown', async () => {
    const bridge = await setup();
    const page = await app(bridge.url);
    await agent(bridge.url);
    await vi.waitFor(() => expect(page.binding.isSessionActive(bridge.operator)).toBe(true));
    await bridge.close();
    await vi.waitFor(() => expect(page.binding.isSessionActive(bridge.operator)).toBe(false));
    expect(page.disconnected).toHaveBeenCalledOnce();
    await bridge.close();
  });
});
