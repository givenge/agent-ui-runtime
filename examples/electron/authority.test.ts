import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime } from '@agent-ui-runtime/core';
import type { ActionContext, ApprovalMode, ConfirmationRequest, ExecuteRequest, Session } from '@agent-ui-runtime/core';
import { createDeviceStore } from '../web/src/devices.js';
import { createNativeAuthority } from './authority.js';

const authorities: ReturnType<typeof createNativeAuthority>[] = [];
afterEach(() => { for (const authority of authorities.splice(0)) authority.clear(); });
function setup(subject = 'operator', approvalMode: ApprovalMode = 'ask-user') {
  let now = 1000;
  const store = createDeviceStore();
  const authority = createNativeAuthority(store, () => now, approvalMode);
  authorities.push(authority);
  const session: Session = { id: 'native-session', subject, expiresAt: 1_000_000 };
  authority.bind('native-instance');
  authority.receiveSessions({ type: 'sessions', connections: [{ connectionId: 'connection-1', session }] });
  const request: ExecuteRequest = { protocolVersion: '0.1', requestId: 'request-1', instanceId: 'native-instance',
    nodeId: 'devices', nodeInstanceId: 'node:1', actionId: 'delete', params: { id: 'dev-wj-001' }, expectedRevision: 3, idempotencyKey: 'delete-1' };
  const confirmation: ConfirmationRequest = { session, operationId: 'op:1', nodeId: request.nodeId,
    nodeInstanceId: request.nodeInstanceId, actionId: request.actionId, params: request.params,
    expectedRevision: request.expectedRevision!, idempotencyKey: request.idempotencyKey!, expiresAt: 61_000 };
  const { params: _params, expiresAt: _expiresAt, ...context } = confirmation;
  let serial = 0;
  function receive(input = request, operationId = 'op:1', status = 'pending_approval') {
    const id = `bridge-${++serial}`;
    authority.receiveRequest({ type: 'request', id, connectionId: 'connection-1', instanceId: 'native-instance', method: 'execute', request: input });
    const response = { type: 'response', id, connectionId: 'connection-1', instanceId: 'native-instance', response: {
      protocolVersion: '0.1', requestId: input.requestId, instanceId: 'native-instance', revision: 3, ok: true,
      data: { operation: { id: operationId, nodeId: input.nodeId, nodeInstanceId: input.nodeInstanceId, actionId: input.actionId, status } },
    } };
    return { response, respond: () => authority.response(response) };
  }
  function operation(status: string, operationId = 'op:1') {
    const id = `bridge-${++serial}`;
    const requestId = `get-operation-${serial}`;
    authority.receiveRequest({ type: 'request', id, connectionId: 'connection-1', instanceId: 'native-instance', method: 'getOperation',
      request: { protocolVersion: '0.1', requestId, instanceId: 'native-instance', operationId } });
    return authority.response({ type: 'response', id, connectionId: 'connection-1', instanceId: 'native-instance', response: {
      protocolVersion: '0.1', requestId, instanceId: 'native-instance', revision: 3, ok: true,
      data: { operation: { id: operationId, nodeId: request.nodeId, nodeInstanceId: request.nodeInstanceId, actionId: 'delete', status } },
    } });
  }
  function missingOperation(operationId = 'op:1') {
    const id = `bridge-${++serial}`;
    const requestId = `get-operation-${serial}`;
    authority.receiveRequest({ type: 'request', id, connectionId: 'connection-1', instanceId: 'native-instance', method: 'getOperation',
      request: { protocolVersion: '0.1', requestId, instanceId: 'native-instance', operationId } });
    const response = { type: 'response', id, connectionId: 'connection-1', instanceId: 'native-instance', response: {
      protocolVersion: '0.1', requestId, instanceId: 'native-instance', revision: 3, ok: false,
      error: { code: 'NOT_FOUND', message: 'The requested resource does not exist.' },
    } };
    return { response, respond: () => authority.response(response) };
  }
  const remove = (patch: Partial<{ id: string; expectedVersion: number; context: ActionContext }> = {}) => authority.remove({ id: 'dev-wj-001', expectedVersion: 0, context, ...patch });
  return { store, authority, session, request, confirmation, context, receive, operation, missingOperation, remove, advance: (ms: number) => { now += ms; } };
}

it('requires a recorded authenticated intent and pending response before any native confirmation', async () => {
  const demo = setup();
  const prompt = vi.fn(async () => true);
  await expect(demo.authority.confirm(demo.confirmation, prompt)).rejects.toThrow('Native authorization denied');
  const initial = demo.receive();
  await expect(demo.authority.confirm(demo.confirmation, prompt)).rejects.toThrow('Native authorization denied');
  expect(prompt).not.toHaveBeenCalled();
  initial.respond();
  await expect(demo.authority.confirm({ ...demo.confirmation, session: { ...demo.session, id: 'forged' } }, prompt)).rejects.toThrow();
  await expect(demo.authority.confirm({ ...demo.confirmation, params: { id: 'dev-wj-002' } }, prompt)).rejects.toThrow();
  expect(prompt).not.toHaveBeenCalled();
  expect(() => demo.remove()).toThrow();
  const reader = setup('reader');
  reader.receive().respond();
  await expect(reader.authority.confirm(reader.confirmation, prompt)).rejects.toThrow();
  expect(reader.store.read().devices).toHaveLength(7);
  const forged = setup();
  forged.receive({ ...forged.request, confirmed: true } as ExecuteRequest).respond();
  await expect(forged.authority.confirm(forged.confirmation, prompt)).rejects.toThrow();
  expect(prompt).not.toHaveBeenCalled();
});

it('automatically approves a bound request in full access and deletes only once without a dialog', async () => {
  const demo = setup('operator', 'full-access');
  const prompt = vi.fn(async () => false);
  const remove = vi.spyOn(demo.store, 'remove');
  await expect(demo.authority.confirm(demo.confirmation, prompt)).rejects.toThrow();
  demo.receive().respond();
  expect(await demo.authority.confirm(demo.confirmation, prompt)).toBe(true);
  expect(await demo.authority.confirm(demo.confirmation, prompt)).toBe(true);
  expect(demo.remove().result).toEqual({ deletedId: 'dev-wj-001' });
  expect(demo.remove().snapshot.version).toBe(1);
  expect(remove).toHaveBeenCalledOnce();
  expect(prompt).not.toHaveBeenCalled();
  expect(demo.store.read().devices).toHaveLength(6);
});

it.each(['reader', 'parameters', 'expiry', 'version', 'reload', 'disconnect'] as const)('retains native authorization in full access after %s changes', async change => {
  const demo = setup(change === 'reader' ? 'reader' : 'operator', 'full-access');
  const prompt = vi.fn(async () => true);
  demo.receive().respond();
  const confirmation = change === 'parameters' ? { ...demo.confirmation, params: { id: 'dev-wj-002' } } : demo.confirmation;
  if (change === 'expiry') demo.advance(60_001);
  if (change === 'version') demo.store.remove('dev-other', 0, 'human-change');
  if (change === 'reload') demo.authority.bind('another-instance');
  if (change === 'disconnect') demo.authority.receiveSessions({ type: 'sessions', connections: [] });
  const result = await demo.authority.confirm(confirmation, prompt).catch(() => false);
  expect(result).toBe(false);
  expect(() => demo.remove()).toThrow();
  expect(prompt).not.toHaveBeenCalled();
  expect(demo.store.read().devices.some(device => device.id === 'dev-wj-001')).toBe(true);
});

it('rejects an invalid native approval mode', () => {
  expect(() => createNativeAuthority(undefined, undefined, 'invalid' as ApprovalMode)).toThrow('Invalid approval mode');
});

it('uses one native decision and consumes only the exact approved request once', async () => {
  const demo = setup();
  const remove = vi.spyOn(demo.store, 'remove');
  demo.receive().respond();
  let decide!: (approved: boolean) => void;
  const prompt = vi.fn(() => new Promise<boolean>(resolve => { decide = resolve; }));
  const first = demo.authority.confirm(demo.confirmation, prompt);
  const duplicate = demo.authority.confirm(demo.confirmation, prompt);
  expect(prompt).toHaveBeenCalledOnce();
  expect(remove).not.toHaveBeenCalled();
  expect(() => demo.remove()).toThrow();
  decide(true);
  expect(await first).toBe(true);
  expect(await duplicate).toBe(true);
  expect(() => demo.remove({ id: 'dev-wj-002' })).toThrow();
  expect(() => demo.remove({ context: { ...demo.context, operationId: 'other-op' } })).toThrow();
  expect(() => demo.remove({ expectedVersion: 1 })).toThrow();
  const result = demo.remove();
  expect(result).toMatchObject({ result: { deletedId: 'dev-wj-001' }, snapshot: { version: 1 } });
  demo.receive({ ...demo.request, requestId: 'replay' }, 'op:1', 'succeeded').respond();
  expect(demo.remove()).toEqual(result);
  expect(remove).toHaveBeenCalledOnce();
  expect(demo.store.read().devices.some(device => device.id === 'dev-wj-002')).toBe(true);
  demo.receive({ ...demo.request, requestId: 'conflict', params: { id: 'dev-wj-002' } }).respond();
  await expect(demo.authority.confirm({ ...demo.confirmation, params: { id: 'dev-wj-002' } }, prompt)).rejects.toThrow();
  expect(prompt).toHaveBeenCalledOnce();
});

it.each(['deny', 'version', 'disconnect', 'reload', 'expiry'] as const)('does not grant deletion when approval is invalidated by %s', async scenario => {
  const demo = setup();
  demo.receive().respond();
  let decide!: (approved: boolean) => void;
  const decision = demo.authority.confirm(demo.confirmation, () => new Promise(resolve => { decide = resolve; }));
  if (scenario === 'version') demo.store.remove('dev-wj-002', 0, 'human-change');
  if (scenario === 'disconnect') {
    demo.authority.receiveSessions({ type: 'sessions', connections: [] });
    demo.authority.receiveSessions({ type: 'sessions', connections: [{ connectionId: 'new-connection', session: demo.session }] });
  }
  if (scenario === 'reload') demo.authority.bind('new-instance');
  if (scenario === 'expiry') demo.advance(60_001);
  decide(scenario !== 'deny');
  expect(await decision).toBe(false);
  expect(() => demo.remove()).toThrow();
  expect(demo.store.read().devices.some(device => device.id === 'dev-wj-001')).toBe(true);
});

it('checks native business version again after approval and ignores renderer expiry extensions', async () => {
  const demo = setup();
  demo.receive().respond();
  expect(await demo.authority.confirm({ ...demo.confirmation, expiresAt: 999_999 }, async () => true)).toBe(true);
  demo.store.remove('dev-wj-002', 0, 'concurrent');
  expect(() => demo.remove()).toThrow();
  const extended = setup();
  extended.receive().respond();
  expect(await extended.authority.confirm({ ...extended.confirmation, expiresAt: 999_999 }, async () => true)).toBe(true);
  extended.advance(60_001);
  expect(extended.remove()).toMatchObject({ snapshot: { version: 1 } });
  const expired = setup();
  expired.receive().respond();
  expect(await expired.authority.confirm({ ...expired.confirmation, expiresAt: 999_999 }, async () => true)).toBe(true);
  expired.advance(300_001);
  expect(expired.authority.active(expired.session)).toBe(true);
  expect(() => expired.remove()).toThrow();
  expect(expired.store.read().devices).toHaveLength(7);
});

it.each([['getOperation', 'failed'], ['getOperation', 'unknown'], ['execute', 'failed'], ['execute', 'unknown']] as const)('revokes unconsumed native approval when %s reports %s', async (method, status) => {
  const demo = setup();
  demo.receive().respond();
  expect(await demo.authority.confirm(demo.confirmation, async () => true)).toBe(true);
  expect(method === 'getOperation' ? demo.operation(status) : demo.receive({ ...demo.request, requestId: 'terminal-replay' }, 'op:1', status).respond()).toBe(true);
  expect(() => demo.remove()).toThrow();
  expect(demo.store.read()).toMatchObject({ version: 0 });
  expect(demo.store.read().devices).toHaveLength(7);
});

it('does not revoke another operation and preserves already-consumed business results', async () => {
  const demo = setup();
  demo.receive().respond();
  expect(await demo.authority.confirm(demo.confirmation, async () => true)).toBe(true);
  demo.operation('failed', 'other-operation');
  const removed = demo.remove();
  demo.operation('unknown');
  expect(demo.remove()).toEqual(removed);
  expect(demo.store.read().version).toBe(1);
});

it('forwards a real Core expired-operation error and revokes an unconsumed native approval', async () => {
  const demo = setup();
  let time = 1000;
  let context: ActionContext | undefined;
  const handler = vi.fn((_params: unknown, nativeContext: ActionContext) => { context = nativeContext; throw new Error('Business failed before native removal.'); });
  const runtime = createRuntime({ instanceId: 'native-instance', app: { id: 'test', name: 'Test' }, now: () => time,
    limits: { operationTtlMs: 10 }, policy: () => ({ devices: { fields: [], actions: ['delete'] } }),
    confirm: request => demo.authority.confirm(request, async () => true) });
  const node = runtime.registerNode({ id: 'devices', role: 'region', description: 'Devices', state: {}, actions: [{
    id: 'delete', description: 'Delete', inputSchema: true, resultSchema: true, sideEffect: true, requiresApproval: true, handler,
  }] });
  const client = runtime.connect(demo.session);
  const request = { ...demo.request, nodeInstanceId: node.instanceId, expectedRevision: runtime.revision };
  const pending = demo.receive(request);
  const response = client.execute(request);
  expect(response).toMatchObject({ ok: true, data: { operation: { status: 'pending_approval' } } });
  if (!response.ok) throw new Error(response.error.code);
  expect(demo.authority.response({ ...pending.response, response })).toBe(true);
  const query = { protocolVersion: '0.1' as const, requestId: 'expired-query', instanceId: runtime.instanceId, operationId: response.data.operation.id };
  await vi.waitFor(() => expect(client.getOperation(query)).toMatchObject({ ok: true, data: { operation: { status: 'failed' } } }));
  expect(handler).toHaveBeenCalledOnce();
  time += 11;
  demo.advance(11);
  demo.authority.receiveRequest({ type: 'request', id: 'expired-bridge', connectionId: 'connection-1', instanceId: runtime.instanceId, method: 'getOperation', request: query });
  const expired = client.getOperation(query);
  expect(expired).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  expect(demo.authority.response({ type: 'response', id: 'expired-bridge', connectionId: 'connection-1', instanceId: runtime.instanceId, response: expired })).toBe(true);
  expect(context).toBeDefined();
  expect(() => demo.authority.remove({ id: 'dev-wj-001', expectedVersion: 0, context: context! })).toThrow();
  expect(demo.store.read()).toMatchObject({ version: 0 });
  expect(demo.store.read().devices).toHaveLength(7);
});

it('binds missing-operation errors to their request and preserves unrelated or consumed approvals', async () => {
  const demo = setup();
  demo.receive().respond();
  expect(await demo.authority.confirm(demo.confirmation, async () => true)).toBe(true);
  expect(demo.missingOperation('other-operation').respond()).toBe(true);
  const pending = demo.missingOperation();
  expect(() => demo.authority.response({ ...pending.response, connectionId: 'other-connection' })).toThrow();
  expect(() => demo.authority.response({ ...pending.response, response: { ...pending.response.response, requestId: 'other-request' } })).toThrow();
  const removed = demo.remove();
  expect(pending.respond()).toBe(true);
  expect(demo.remove()).toEqual(removed);
  expect(demo.store.read().version).toBe(1);
});

it.each(['wrong-code', 'invalid-message', 'extra-data', 'execute'] as const)('does not accept an unrelated or malformed expired-operation response: %s', scenario => {
  const demo = setup();
  demo.receive().respond();
  const pending = scenario === 'execute' ? demo.receive({ ...demo.request, requestId: 'replay' }) : demo.missingOperation();
  const response = { protocolVersion: '0.1', requestId: pending.response.response.requestId, instanceId: 'native-instance', revision: 3, ok: false,
    error: { code: scenario === 'wrong-code' ? 'FORBIDDEN' : 'NOT_FOUND', message: scenario === 'invalid-message' ? 42 : 'Not found.' },
    ...(scenario === 'extra-data' ? { data: {} } : {}) };
  expect(() => demo.authority.response({ ...pending.response, response })).toThrow();
  expect(demo.store.read().version).toBe(0);
});

it('rejects cross-connection responses and session substitution, and makes late responses harmless', () => {
  const demo = setup();
  const pending = demo.receive();
  expect(() => demo.authority.response({ ...pending.response, connectionId: 'other-connection' })).toThrow();
  expect(() => demo.authority.response({ ...pending.response, response: { ...pending.response.response, requestId: 'wrong' } })).toThrow();
  expect(() => demo.authority.receiveSessions({ type: 'sessions', connections: [{ connectionId: 'connection-1', session: { ...demo.session, subject: 'reader' } }] })).toThrow();
  demo.authority.clear();
  expect(pending.respond()).toBe(false);
  expect(demo.store.read().devices).toHaveLength(7);
});

it('always obtains native confirmation for human deletion and rechecks document/version after it', async () => {
  const demo = setup();
  expect(await demo.authority.removeHuman({ id: 'dev-wj-001', expectedVersion: 0 }, async () => false)).toBeNull();
  expect(demo.store.read().devices).toHaveLength(7);
  let decide!: (approved: boolean) => void;
  const pending = demo.authority.removeHuman({ id: 'dev-wj-001', expectedVersion: 0 }, () => new Promise(resolve => { decide = resolve; }));
  demo.authority.bind('new-document');
  decide(true);
  await expect(pending).rejects.toThrow();
  const result = await demo.authority.removeHuman({ id: 'dev-wj-001', expectedVersion: 0 }, async (_device, session, expiresAt) => {
    expect(session).toBeNull(); expect(expiresAt).toBe(301_000); return true;
  });
  expect(result).toMatchObject({ result: { deletedId: 'dev-wj-001' }, snapshot: { version: 1 } });
  const expired = setup();
  const late = expired.authority.removeHuman({ id: 'dev-wj-001', expectedVersion: 0 }, () => new Promise(resolve => { decide = resolve; }));
  expired.advance(300_001);
  decide(true);
  await expect(late).rejects.toThrow();
  expect(expired.store.read().devices).toHaveLength(7);
});
