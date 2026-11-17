import { describe, expect, it, vi } from 'vitest';
import {
  createRuntime, OperationUncertain,
  type ActionDefinition, type ExecuteRequest, type Grants, type JsonValue,
  type NodeDefinition, type Response, type RuntimeOptions,
} from '../src/index.js';

let sequence = 0;
const request = <T extends object>(fields: T) => ({
  protocolVersion: '0.1' as const, requestId: `request-${++sequence}`, instanceId: 'test-runtime', ...fields,
});
function data<T>(response: Response<T>): T {
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error.code);
  return response.data;
}
function error(response: Response<unknown>, code: string) {
  expect(response).toMatchObject({ ok: false, error: { code } });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const action = (handler: ActionDefinition['handler'], patch: Partial<ActionDefinition> = {}): ActionDefinition => ({
  id: 'save', description: 'Save a public value',
  inputSchema: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
  resultSchema: {
    type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false,
  },
  sideEffect: true, handler, ...patch,
});
function setup(options: Partial<RuntimeOptions> = {}, definition: Partial<NodeDefinition> = {}) {
  const handler = vi.fn(() => ({ value: 'saved' }));
  const runtime = createRuntime({
    instanceId: 'test-runtime', app: { id: 'test', name: 'Test app' }, now: () => 1_000,
    policy: () => ({ root: { fields: ['value', 'items'], actions: ['save', 'read'] } }), ...options,
  });
  const node = runtime.registerNode({
    id: 'root', role: 'region', description: 'Public root', state: { value: 'initial' },
    actions: [action(handler)], ...definition,
  });
  const client = runtime.connect({ id: 'session-a', subject: 'operator', expiresAt: 1_000_000 });
  const execute = (patch: Partial<ExecuteRequest> = {}) => client.execute(request({
    nodeId: 'root', nodeInstanceId: node.instanceId, actionId: 'save', params: {},
    expectedRevision: runtime.revision, idempotencyKey: `key-${++sequence}`, ...patch,
  }));
  const operation = (operationId: string) => data(client.getOperation(request({ operationId }))).operation;
  return { runtime, node, client, handler, execute, operation };
}

describe('registration and state projection', () => {
  it('rejects invalid trees, removes a subtree atomically and protects remounted instances', () => {
    const s = setup({ policy: () => ({
      root: { fields: ['value'], actions: ['save'] }, child: { fields: ['value'], actions: [] },
    }) });
    const childDefinition = { id: 'child', parentId: 'root', role: 'item', description: 'Child', state: { value: 2 } };
    expect(() => s.runtime.registerNode({ ...childDefinition, id: 'root' })).toThrow();
    expect(() => s.runtime.registerNode({ ...childDefinition, parentId: 'missing' })).toThrow();
    expect(() => s.runtime.registerNode({ ...childDefinition, parentId: 'child' })).toThrow();
    s.runtime.registerNode(childDefinition);
    const snapshot = data(s.client.query(request({})));
    const revision = s.runtime.revision;
    s.node.unregister();
    expect(s.runtime.revision).toBe(revision + 1);
    expect(data(s.client.query(request({}))).nodes).toEqual([]);
    const changes = data(s.client.changes(request({ cursor: snapshot.cursor, limit: 1 })));
    expect(changes.batches).toHaveLength(1);
    expect(changes.batches[0]!.events).toHaveLength(2);
    expect(changes.batches[0]!.events.every(event => event.type === 'removed')).toBe(true);
    const remounted = s.runtime.registerNode({
      id: 'root', role: 'region', description: 'New root', state: { value: 'new' }, actions: [action(s.handler)],
    });
    expect(remounted.instanceId).not.toBe(s.node.instanceId);
    error(s.execute(), 'STALE_INSTANCE');
    try { s.node.update({ state: { value: 'stale' } }); } catch { /* Stale handles may reject or be inert. */ }
    try { s.node.unregister(); } catch { /* Stale handles may reject or be inert. */ }
    expect(data(s.client.query(request({}))).nodes[0]!.state).toEqual({ value: 'new' });
  });

  it('copies observations and response data; subscriptions report committed revisions', () => {
    const initial = { value: 'initial', items: [{ label: 'first' }] };
    const s = setup({}, { state: initial });
    initial.items[0]!.label = 'not published';
    const snapshot = data(s.client.query(request({})));
    expect(snapshot.nodes[0]!.state.items).toEqual([{ label: 'first' }]);
    (snapshot.nodes[0]!.state.items as { label: string }[])[0]!.label = 'tampered response';
    expect(data(s.client.query(request({}))).nodes[0]!.state.items).toEqual([{ label: 'first' }]);
    const listener = vi.fn();
    const unsubscribe = s.runtime.subscribe(listener);
    s.runtime.subscribe(() => { throw new Error('observer failed'); });
    const next = { value: 'committed' };
    s.node.update({ state: next });
    next.value = 'not committed';
    expect(listener).toHaveBeenCalledWith(s.runtime.revision);
    expect(data(s.client.query(request({}))).nodes[0]!.state).toEqual({ value: 'committed' });
    unsubscribe();
    s.node.update({ state: { value: 'later' } });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('filters fields, capabilities, hidden parent IDs and change data with the same scope', () => {
    const s = setup({ policy: () => ({ child: { fields: ['value'], actions: ['read'] } }) }, {
      state: { value: 'root', secret: 'credential' },
    });
    const child = s.runtime.registerNode({
      id: 'child', parentId: 'root', role: 'item', description: 'Visible child',
      state: { value: 'visible', secret: 'credential' },
      actions: [action(s.handler), action(s.handler, { id: 'read', sideEffect: false })],
    });
    const found = data(s.client.describe(request({})));
    expect(found.nodes).toHaveLength(1);
    expect(found.nodes[0]!.parentId).toBeUndefined();
    expect(found.nodes[0]!.actions.map(item => item.id)).toEqual(['read']);
    const snapshot = data(s.client.query(request({})));
    expect(snapshot.nodes[0]!.state).toEqual({ value: 'visible' });
    error(s.client.query(request({ nodeId: 'child', fields: ['value', 'secret'] })), 'FORBIDDEN');
    child.update({ state: { value: 'updated', secret: 'new credential' } });
    const changes = data(s.client.changes(request({ cursor: snapshot.cursor })));
    expect(JSON.stringify(changes)).not.toContain('credential');
    expect(JSON.stringify(changes)).not.toContain('parentId');
    expect(changes.batches[0]!.events[0]).toMatchObject({ type: 'updated', node: { state: { value: 'updated' } } });
  });

  it('paginates nodes and arrays without allowing mixed-version continuation', () => {
    const s = setup({ policy: () => ({ root: { fields: ['items'], actions: [] }, child: { fields: ['value'], actions: [] } }) }, {
      state: { items: [1, 2, 3] },
    });
    s.runtime.registerNode({ id: 'child', role: 'item', description: 'Child', state: { value: 4 } });
    const first = data(s.client.query(request({ limit: 1 })));
    expect(first).toMatchObject({ truncated: true, nextOffset: 1 });
    const second = data(s.client.query(request({ offset: first.nextOffset!, limit: 1, cursor: first.cursor })));
    expect(second.nodes[0]!.id).toBe('child');
    const page = data(s.client.query(request({ nodeId: 'root', list: { field: 'items', limit: 2 } })));
    expect(page.nodes[0]!.state).toEqual({ items: [1, 2] });
    expect(page).toMatchObject({ truncated: true, page: { offset: 0, total: 3, nextOffset: 2 } });
    const tail = data(s.client.query(request({ nodeId: 'root', list: { field: 'items', offset: 2 }, cursor: page.cursor })));
    expect(tail.nodes[0]!.state).toEqual({ items: [3] });
    s.node.update({ state: { items: [5] } });
    error(s.client.query(request({ offset: 1, cursor: first.cursor })), 'CONFLICT');
  });

  it('requires resynchronization for scope changes, runtime changes and evicted history', () => {
    let grants: Grants = { root: { fields: ['value'], actions: ['save'] } };
    const s = setup({ policy: () => grants, limits: { maxHistoryBatches: 1 } });
    const snapshot = data(s.client.query(request({})));
    s.node.update({ state: { value: 'one' } });
    s.node.update({ state: { value: 'two' } });
    error(s.client.changes(request({ cursor: snapshot.cursor })), 'RESYNC_REQUIRED');
    const current = data(s.client.query(request({})));
    error(s.client.changes(request({ cursor: { ...current.cursor, instanceId: 'old-runtime' } })), 'RESYNC_REQUIRED');
    grants = { root: { fields: [], actions: ['save'] } };
    error(s.client.changes(request({ cursor: current.cursor })), 'RESYNC_REQUIRED');
    error(s.client.query(request({ cursor: current.cursor })), 'RESYNC_REQUIRED');
    expect(data(s.client.query(request({}))).nodes[0]!.state).toEqual({});
  });

  it('advances change cursors past hidden events without leaking the hidden node', () => {
    const s = setup();
    const snapshot = data(s.client.query(request({})));
    s.runtime.registerNode({ id: 'hidden', role: 'item', description: 'Secret object', state: { secret: 'hidden data' } });
    const changes = data(s.client.changes(request({ cursor: snapshot.cursor })));
    expect(changes.cursor.revision).toBe(s.runtime.revision);
    expect(changes.batches.flatMap(batch => batch.events)).toEqual([]);
    expect(JSON.stringify(changes)).not.toContain('hidden');
  });
});

describe('execution boundary and operation isolation', () => {
  it('rejects bad input, forged identity/approval, unavailable and stale targets before invoking handlers', async () => {
    const s = setup();
    error(s.execute({ params: { value: 42 } }), 'INVALID_PARAMS');
    error(s.execute({ confirmed: true } as Partial<ExecuteRequest>), 'INVALID_REQUEST');
    error(s.execute({ subject: 'administrator' } as Partial<ExecuteRequest>), 'INVALID_REQUEST');
    error(s.execute({ expectedRevision: s.runtime.revision - 1 }), 'CONFLICT');
    error(s.execute({ nodeInstanceId: 'old-instance' }), 'STALE_INSTANCE');
    error(s.execute({ instanceId: 'wrong-runtime' }), 'STALE_INSTANCE');
    const missingKey = request({ nodeId: 'root', nodeInstanceId: s.node.instanceId, actionId: 'save', params: {}, expectedRevision: s.runtime.revision });
    error(s.client.execute(missingKey), 'INVALID_REQUEST');
    s.node.update({ available: false });
    error(s.execute(), 'UNAVAILABLE');
    await settle();
    expect(s.handler).not.toHaveBeenCalled();
  });

  it('denies absent, empty and inherited grants, and expired sessions', async () => {
    for (const policy of [() => ({}), () => Object.create({ root: { fields: ['value'], actions: ['save'] } }) as Grants]) {
      const s = setup({ policy });
      const found = s.client.describe(request({}));
      if (found.ok) expect(found.data.nodes).toEqual([]);
      else expect(found.error.code).toBe('FORBIDDEN');
      error(s.execute(), 'FORBIDDEN');
      await settle();
      expect(s.handler).not.toHaveBeenCalled();
    }
    const denied = createRuntime({ instanceId: 'test-runtime', app: { id: 'test', name: 'Test' } });
    const handler = vi.fn(() => ({ value: 'saved' }));
    const node = denied.registerNode({ id: 'root', role: 'region', description: 'Root', state: {}, actions: [action(handler)] });
    const client = denied.connect({ id: 'no-policy', subject: 'operator', expiresAt: Date.now() + 60_000 });
    error(client.execute(request({
      nodeId: 'root', nodeInstanceId: node.instanceId, actionId: 'save', params: {},
      expectedRevision: denied.revision, idempotencyKey: 'no-policy',
    })), 'FORBIDDEN');
    await settle();
    expect(handler).not.toHaveBeenCalled();
    const s = setup();
    const expired = s.runtime.connect({ id: 'expired', subject: 'operator', expiresAt: 1_000 });
    error(expired.query(request({})), 'UNAUTHENTICATED');
  });

  it('keeps operation results private to their session and rechecks current action grants', async () => {
    let grants: Grants = { root: { fields: ['value'], actions: ['save'] } };
    const s = setup({ policy: () => grants });
    const started = data(s.execute()).operation;
    await settle();
    expect(s.operation(started.id).result).toEqual({ value: 'saved' });
    const other = s.runtime.connect({ id: 'session-b', subject: 'operator', expiresAt: 1_000_000 });
    error(other.getOperation(request({ operationId: started.id })), 'NOT_FOUND');
    grants = { root: { fields: ['value'], actions: [] } };
    error(s.client.getOperation(request({ operationId: started.id })), 'FORBIDDEN');
  });

  it('starts handlers asynchronously and does not confuse business completion with observed state', async () => {
    const s = setup();
    const revision = s.runtime.revision;
    const operation = data(s.execute()).operation;
    expect(operation.status).toBe('running');
    expect(s.handler).not.toHaveBeenCalled();
    await settle();
    expect(s.operation(operation.id)).toMatchObject({ status: 'succeeded', result: { value: 'saved' }, observedRevision: revision });
    expect(data(s.client.query(request({}))).nodes[0]!.state).toEqual({ value: 'initial' });
  });

  it('sanitizes handler errors, validates public results and isolates audit failures', async () => {
    const audit = vi.fn(() => { throw new Error('audit unavailable'); });
    const throwing = vi.fn(() => { throw new Error('credential=super-secret'); });
    const s = setup({ audit }, { actions: [action(throwing)] });
    const started = data(s.execute({ params: { value: 'private-parameter' } })).operation;
    await settle();
    expect(s.operation(started.id)).toMatchObject({ status: 'failed', error: { code: 'BUSINESS_FAILED' } });
    expect(JSON.stringify(s.operation(started.id))).not.toContain('super-secret');
    expect(JSON.stringify(audit.mock.calls)).not.toContain('private-parameter');
    s.node.update({ actions: [action(() => ({ value: 'public', token: 'not-public' }))] });
    const invalid = data(s.execute()).operation;
    await settle();
    expect(s.operation(invalid.id)).toMatchObject({ status: 'failed', error: { code: 'INVALID_RESULT' } });
    expect(JSON.stringify(s.operation(invalid.id))).not.toContain('not-public');
  });

  it('serializes writes and checks a queued operation again before its handler runs', async () => {
    const release = deferred<JsonValue>();
    const firstHandler = vi.fn(() => release.promise);
    const s = setup({}, { actions: [action(firstHandler)] });
    const first = data(s.execute({ idempotencyKey: 'first' })).operation;
    const second = data(s.execute({ idempotencyKey: 'second' })).operation;
    await settle();
    expect(firstHandler).toHaveBeenCalledTimes(1);
    s.node.update({ state: { value: 'user edited' } });
    release.resolve({ value: 'saved' });
    await settle();
    expect(s.operation(first.id).status).toBe('succeeded');
    expect(s.operation(second.id)).toMatchObject({ status: 'failed', error: { code: 'CONFLICT' } });
    expect(firstHandler).toHaveBeenCalledTimes(1);
  });
});

describe('approval modes', () => {
  it('rejects invalid initialization modes and captures the trusted configuration', async () => {
    for (const approvalMode of ['automatic', '', null, false]) {
      expect(() => setup({ approvalMode: approvalMode as never })).toThrow('Invalid approval mode.');
    }
    const options: Partial<RuntimeOptions> = { approvalMode: 'ask-user' };
    const s = setup(options, { actions: [action(() => ({ value: 'saved' }), { requiresApproval: true })] });
    options.approvalMode = 'full-access';
    const pending = data(s.execute()).operation;
    expect(pending.status).toBe('pending_approval');
    await settle();
    expect(s.operation(pending.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_REQUIRED' } });
  });

  it.each(['action', 'policy'] as const)('executes %s-configured approval in full access without prompting or duplicate effects', async source => {
    const confirm = vi.fn(async () => false);
    const audit = vi.fn();
    const handler = vi.fn(() => ({ value: 'saved' }));
    const s = setup({ approvalMode: 'full-access', confirm, audit, policy: () => ({
      root: { fields: ['value'], actions: ['save', 'read'], ...(source === 'policy' ? { requireApproval: ['save'] } : {}) },
    }) }, { actions: [action(handler, { requiresApproval: source === 'action' }), action(handler, { id: 'read', sideEffect: false })] });
    const found = data(s.client.describe(request({})));
    expect(found.nodes[0]!.actions[0]!.requiresApproval).toBe(false);
    expect(found.nodes[0]!.actions[1]!.requiresApproval).toBeUndefined();
    const before = data(s.client.query(request({}))).cursor;
    s.node.update({ state: { value: 'changed' } });
    const event = data(s.client.changes(request({ cursor: before }))).batches[0]!.events[0]!;
    expect(event.type).toBe('updated');
    if (event.type !== 'removed') expect(event.node.actions[0]!.requiresApproval).toBe(false);
    const input = { params: { value: 'private-parameter' }, idempotencyKey: 'full-access', expectedRevision: s.runtime.revision };
    const first = data(s.execute(input)).operation;
    expect(first.status).toBe('running');
    expect(data(s.execute(input)).operation.id).toBe(first.id);
    error(s.execute({ ...input, params: { value: 'different' } }), 'IDEMPOTENCY_CONFLICT');
    await settle();
    expect(s.operation(first.id)).toMatchObject({ status: 'succeeded', result: { value: 'saved' } });
    expect(data(s.execute(input)).operation.id).toBe(first.id);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(confirm).not.toHaveBeenCalled();
    const approvals = audit.mock.calls.map(([event]) => event).filter(event => event.phase === 'approval');
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ approvalMode: 'full-access', operationId: first.id, status: 'running' });
    expect(JSON.stringify(audit.mock.calls)).not.toContain('private-parameter');
  });

  it.each(['default', 'ask-user'] as const)('keeps %s policy-required approval and records user rejection', async mode => {
    const audit = vi.fn();
    const confirm = vi.fn(async () => false);
    const s = setup({ ...(mode === 'default' ? {} : { approvalMode: mode }), confirm, audit,
      policy: () => ({ root: { fields: ['value'], actions: ['save'], requireApproval: ['save'] } }),
    });
    expect(data(s.client.describe(request({}))).nodes[0]!.actions[0]!.requiresApproval).toBe(true);
    const pending = data(s.execute()).operation;
    expect(pending.status).toBe('pending_approval');
    await settle();
    expect(s.operation(pending.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_DENIED' } });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(s.handler).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'approval', approvalMode: 'ask-user', code: 'APPROVAL_DENIED' }));
  });

  it('keeps permission, input, instance and availability checks in full access', async () => {
    const handler = vi.fn(() => ({ value: 'saved' }));
    const s = setup({ approvalMode: 'full-access', policy: session => ({
      root: { fields: ['value'], actions: session.subject === 'operator' ? ['save'] : [] },
    }) }, { actions: [action(handler, { requiresApproval: true })] });
    const reader = s.runtime.connect({ id: 'reader', subject: 'reader', expiresAt: 1_000_000 });
    const input = request({ nodeId: 'root', nodeInstanceId: s.node.instanceId, actionId: 'save', params: {},
      expectedRevision: s.runtime.revision, idempotencyKey: 'reader' });
    error(reader.execute(input), 'FORBIDDEN');
    const expired = s.runtime.connect({ id: 'expired', subject: 'operator', expiresAt: 1000 });
    error(expired.execute(input), 'UNAUTHENTICATED');
    error(s.execute({ approvalMode: 'full-access' } as Partial<ExecuteRequest>), 'INVALID_REQUEST');
    error(s.execute({ params: { value: 42 } }), 'INVALID_PARAMS');
    error(s.execute({ nodeInstanceId: 'old-instance' }), 'STALE_INSTANCE');
    error(s.execute({ expectedRevision: s.runtime.revision - 1 }), 'CONFLICT');
    s.node.update({ available: false });
    error(s.execute(), 'UNAVAILABLE');
    await settle();
    expect(handler).not.toHaveBeenCalled();
    const denied = setup({ approvalMode: 'full-access', policy: () => ({}) });
    error(denied.execute(), 'FORBIDDEN');
    expect(denied.handler).not.toHaveBeenCalled();
  });

  it.each(['revision', 'permission'] as const)('rechecks %s before a queued full-access write', async change => {
    const release = deferred<JsonValue>();
    const handler = vi.fn(() => ({ value: 'saved' }));
    let grants: Grants = { root: { fields: ['value'], actions: ['save', 'read'] } };
    const s = setup({ approvalMode: 'full-access', policy: () => grants }, {
      actions: [action(() => release.promise, { requiresApproval: true }), action(handler, { id: 'read', requiresApproval: true })],
    });
    data(s.execute());
    await settle();
    const queued = data(s.execute({ actionId: 'read' })).operation;
    expect(queued.status).toBe('running');
    if (change === 'revision') s.node.update({ state: { value: 'human changed' } });
    else grants = {};
    release.resolve({ value: 'saved' });
    await settle();
    grants = { root: { fields: ['value'], actions: ['save', 'read'] } };
    expect(s.operation(queued.id)).toMatchObject({ status: 'failed', error: { code: change === 'revision' ? 'CONFLICT' : 'FORBIDDEN' } });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('idempotency and trusted confirmation', () => {
  it('deduplicates pending, running and completed requests, including changed revision after success', async () => {
    const approve = deferred<boolean>();
    const finish = deferred<JsonValue>();
    const confirm = vi.fn(() => approve.promise);
    const handler = vi.fn(() => finish.promise);
    const s = setup({ confirm }, { actions: [action(handler, { requiresApproval: true })] });
    const input = { params: { value: 'same' }, idempotencyKey: 'same', expectedRevision: s.runtime.revision };
    const pending = data(s.execute(input)).operation;
    expect(pending.status).toBe('pending_approval');
    expect(data(s.execute(input)).operation.id).toBe(pending.id);
    error(s.execute({ ...input, params: { value: 'different' } }), 'IDEMPOTENCY_CONFLICT');
    await settle();
    expect(confirm).toHaveBeenCalledTimes(1);
    approve.resolve(true);
    await settle();
    expect(data(s.execute(input)).operation.id).toBe(pending.id);
    expect(handler).toHaveBeenCalledTimes(1);
    s.node.update({ state: { value: 'saved' } });
    finish.resolve({ value: 'saved' });
    await settle();
    expect(data(s.execute(input)).operation).toMatchObject({ id: pending.id, status: 'succeeded' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('canonicalizes object parameters and binds copied request and confirmation data', async () => {
    const approve = deferred<boolean>();
    const handler = vi.fn((params: JsonValue) => ({ value: (params as { value: string }).value }));
    const s = setup({ confirm: async confirmation => {
      (confirmation.params as { value: string }).value = 'confirmation mutation';
      return approve.promise;
    } }, { actions: [action(handler, {
      requiresApproval: true,
      inputSchema: { type: 'object', properties: { value: { type: 'string' }, other: { type: 'number' } }, additionalProperties: false },
    })] });
    const params = { value: 'original', other: 1 };
    const started = data(s.execute({ params, idempotencyKey: 'canonical' })).operation;
    params.value = 'caller mutation';
    expect(data(s.execute({ params: { other: 1, value: 'original' }, idempotencyKey: 'canonical' })).operation.id).toBe(started.id);
    await settle();
    approve.resolve(true);
    await settle();
    expect(s.operation(started.id).result).toEqual({ value: 'original' });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(['denied', 'exception', 'missing'] as const)('never executes when approval is %s', async scenario => {
    const handler = vi.fn(() => ({ value: 'saved' }));
    const s = setup(scenario === 'missing' ? {} : { confirm: async () => {
      if (scenario === 'exception') throw new Error('private confirmation failure');
      return false;
    } }, { actions: [action(handler, { requiresApproval: true })] });
    const response = s.execute();
    await settle();
    if (response.ok) {
      expect(s.operation(response.data.operation.id)).toMatchObject({
        status: 'failed', error: { code: scenario === 'missing' ? 'APPROVAL_REQUIRED' : 'APPROVAL_DENIED' },
      });
    } else {
      expect(response.error.code).toBe('APPROVAL_REQUIRED');
    }
    expect(data(s.client.query(request({}))).nodes[0]!.state).toEqual({ value: 'initial' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('expires approval while pending and while waiting behind another write', async () => {
    let now = 1_000;
    const approval = deferred<boolean>();
    const handler = vi.fn(() => ({ value: 'saved' }));
    const audit = vi.fn();
    const s = setup({ now: () => now, confirm: () => approval.promise, audit, limits: { approvalTtlMs: 20 } }, {
      actions: [action(handler, { requiresApproval: true })],
    });
    const pending = data(s.execute()).operation;
    await settle();
    now += 21;
    approval.resolve(true);
    await settle();
    expect(s.operation(pending.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_EXPIRED' } });
    expect(handler).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'approval', approvalMode: 'ask-user', code: 'APPROVAL_EXPIRED' }));

    const release = deferred<JsonValue>();
    const secondHandler = vi.fn(() => ({ value: 'saved' }));
    const q = setup({ now: () => now, confirm: async () => true, limits: { approvalTtlMs: 20 } }, {
      actions: [action(() => release.promise), action(secondHandler, { id: 'read', requiresApproval: true })],
    });
    data(q.execute());
    await settle();
    const queued = data(q.execute({ actionId: 'read' })).operation;
    await settle();
    now += 21;
    release.resolve({ value: 'released' });
    await settle();
    expect(q.operation(queued.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_EXPIRED' } });
    expect(secondHandler).not.toHaveBeenCalled();
  });

  it.each(['revision', 'instance', 'action', 'permission'] as const)('rechecks %s after approval', async change => {
    const approve = deferred<boolean>();
    const handler = vi.fn(() => ({ value: 'saved' }));
    let grants: Grants = { root: { fields: ['value'], actions: ['save'] } };
    const s = setup({ policy: () => grants, confirm: () => approve.promise }, {
      actions: [action(handler, { requiresApproval: true })],
    });
    const pending = data(s.execute()).operation;
    await settle();
    if (change === 'revision') s.node.update({ state: { value: 'user changed' } });
    if (change === 'action') s.node.update({ actions: [action(handler, { requiresApproval: true })] });
    if (change === 'instance') {
      s.node.unregister();
      s.runtime.registerNode({ id: 'root', role: 'region', description: 'Remounted', state: { value: 'new' }, actions: [action(handler)] });
    }
    if (change === 'permission') grants = {};
    approve.resolve(true);
    await settle();
    expect(handler).not.toHaveBeenCalled();
    if (change === 'permission') error(s.client.getOperation(request({ operationId: pending.id })), 'FORBIDDEN');
    else expect(s.operation(pending.id)).toMatchObject({ status: 'failed', error: { code: change === 'instance' ? 'STALE_INSTANCE' : 'CONFLICT' } });
  });

  it('allows an unrelated write and reads while another operation is awaiting approval', async () => {
    const approve = deferred<boolean>();
    const handler = vi.fn(() => ({ value: 'saved' }));
    const s = setup({ confirm: () => approve.promise }, {
      actions: [action(handler, { requiresApproval: true }), action(handler, { id: 'read' })],
    });
    const waiting = data(s.execute()).operation;
    const independent = data(s.execute({ actionId: 'read' })).operation;
    await settle();
    expect(s.operation(waiting.id).status).toBe('pending_approval');
    expect(s.operation(independent.id).status).toBe('succeeded');
    expect(data(s.client.query(request({}))).nodes).toHaveLength(1);
    approve.resolve(false);
    await settle();
  });

  it('keeps uncertain operations uncertain and never retries their side effect', async () => {
    const handler = vi.fn(() => { throw new OperationUncertain(); });
    const s = setup({}, { actions: [action(handler)] });
    const started = data(s.execute({ idempotencyKey: 'uncertain' })).operation;
    await settle();
    expect(s.operation(started.id)).toMatchObject({ status: 'unknown', error: { code: 'UNKNOWN_RESULT' } });
    expect(data(s.execute({ idempotencyKey: 'uncertain' })).operation.id).toBe(started.id);
    await settle();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('bounded resource use', () => {
  it('returns byte-bounded pages and never splits a revision batch', () => {
    const s = setup({ limits: { maxResponseBytes: 2048 } }, {
      state: { items: Array.from({ length: 5 }, (_, id) => ({ id, label: '中'.repeat(200) })) },
    });
    const first = s.client.query(request({ nodeId: 'root', list: { field: 'items' } }));
    const firstData = data(first);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(2048);
    expect(firstData.truncated).toBe(true);
    expect(firstData.page!.nextOffset).toBeGreaterThan(0);
    const tail = data(s.client.query(request({
      nodeId: 'root', list: { field: 'items', offset: firstData.page!.nextOffset! }, cursor: firstData.cursor,
    })));
    expect((tail.nodes[0]!.state.items as { id: number }[])[0]!.id).toBe(firstData.page!.nextOffset);
    s.node.update({ state: { value: 'x'.repeat(3000) } });
    error(s.client.changes(request({ cursor: firstData.cursor })), 'RESPONSE_TOO_LARGE');
  });

  it('evicts history by bytes and rejects output that cannot fit the response envelope', async () => {
    const s = setup({ limits: { maxHistoryBytes: 100, maxResponseBytes: 2048 } }, {
      actions: [action(() => ({ value: 'x'.repeat(1900) }))],
    });
    const before = data(s.client.query(request({})));
    s.node.update({ state: { value: 'x'.repeat(200) } });
    error(s.client.changes(request({ cursor: before.cursor })), 'RESYNC_REQUIRED');
    const started = data(s.execute()).operation;
    await settle();
    expect(s.operation(started.id)).toMatchObject({ status: 'failed', error: { code: 'RESPONSE_TOO_LARGE' } });
    expect(s.operation(started.id).result).toBeUndefined();
  });

  it('rejects oversized requests and unpageable data explicitly', () => {
    const s = setup({ limits: { maxRequestBytes: 512, maxResponseBytes: 2_048 } }, { state: { value: 'x'.repeat(4_000) } });
    error(s.execute({ params: { value: 'x'.repeat(1_000) } }), 'INVALID_REQUEST');
    error(s.client.query(request({})), 'RESPONSE_TOO_LARGE');
    expect(s.handler).not.toHaveBeenCalled();
  });

  it('caps pending operations and releases terminal records after their retention window', async () => {
    let now = 1_000;
    const gate = deferred<JsonValue>();
    const s = setup({ now: () => now, limits: { maxPendingOperations: 1, operationTtlMs: 10 } }, {
      actions: [action(() => gate.promise)],
    });
    const first = data(s.execute()).operation;
    error(s.execute(), 'RESOURCE_LIMIT');
    gate.resolve({ value: 'saved' });
    await settle();
    expect(s.operation(first.id).status).toBe('succeeded');
    now += 11;
    error(s.client.getOperation(request({ operationId: first.id })), 'NOT_FOUND');
  });

  it('enforces request rate and rejects nonpositive limits', () => {
    expect(() => setup({ limits: { maxNodes: 0 } })).toThrow();
    const s = setup({ limits: { maxRequestsPerMinute: 1 } });
    data(s.client.query(request({})));
    error(s.client.query(request({})), 'RATE_LIMITED');
  });
});

describe('audit and session binding', () => {
  it('records rejected targets and approval decisions without parameters or results', async () => {
    const audit = vi.fn();
    const s = setup({ audit, confirm: async () => true }, { actions: [action(() => ({ value: 'private-result' }), { requiresApproval: true })] });
    error(s.execute({ params: { value: 123 } }), 'INVALID_PARAMS');
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      phase: 'request', nodeId: 'root', nodeInstanceId: s.node.instanceId, actionId: 'save', code: 'INVALID_PARAMS',
    }));
    const started = data(s.execute({ params: { value: 'private-parameter' } })).operation;
    await settle();
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'approval', approvalMode: 'ask-user', operationId: started.id, status: 'running' }));
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ phase: 'completion', operationId: started.id, status: 'succeeded' }));
    expect(JSON.stringify(audit.mock.calls)).not.toContain('private-');
  });

  it('isolates reused session IDs and allows recovery only with the same trusted binding', async () => {
    const s = setup();
    const before = data(s.client.query(request({})));
    const started = data(s.execute()).operation;
    await settle();
    const another = s.runtime.connect({ id: 'session-a', subject: 'different-person', expiresAt: 1_000_000 });
    error(another.getOperation(request({ operationId: started.id })), 'NOT_FOUND');
    error(another.changes(request({ cursor: before.cursor })), 'RESYNC_REQUIRED');
    const reconnected = s.runtime.connect({ id: 'session-a', subject: 'operator', expiresAt: 1_000_000 });
    expect(data(reconnected.getOperation(request({ operationId: started.id }))).operation.status).toBe('succeeded');
    error(reconnected.query(request({ cursor: before.cursor })), 'RESYNC_REQUIRED');
  });
});
