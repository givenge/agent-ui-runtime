import { describe, expect, it, vi } from 'vitest';
import { createDeviceDemo } from '../../../examples/direct.js';
import fixture from '../../../examples/fixtures/devices.json' with { type: 'json' };
import type { ExecuteRequest, Response } from '../src/index.js';

function data<T>(response: Response<T>): T {
  expect(response.ok).toBe(true);
  if (!response.ok) throw new Error(response.error.code);
  return response.data;
}
const settle = () => new Promise<void>(resolve => setTimeout(resolve, 0));
type Demo = ReturnType<typeof createDeviceDemo>;
function target(demo: Demo) {
  const discovered = data(demo.client.describe(demo.request({})));
  expect(discovered.nodes[0]!.actions.map(action => action.id)).toEqual(['search', 'detail', 'delete']);
  return discovered.nodes[0]!;
}
function deletion(demo: Demo, key = 'delete-one') {
  const node = target(demo);
  const snapshot = demo.client.query(demo.request({ nodeId: node.id }));
  data(snapshot);
  return demo.request({
    nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'delete',
    params: { id: 'dev-wj-001' }, expectedRevision: snapshot.revision, idempotencyKey: key,
  });
}
function operation(demo: Demo, operationId: string) {
  return data(demo.client.getOperation(demo.request({ operationId }))).operation;
}

describe('device tasks from the P0 fixture', () => {
  it('discovers and reads before finding exactly the two specified devices and their details', async () => {
    const demo = createDeviceDemo();
    const node = target(demo);
    const snapshot = data(demo.client.query(demo.request({ nodeId: node.id, list: { field: 'devices', limit: 2 } })));
    expect(snapshot.page).toMatchObject({ total: 7, nextOffset: 2 });
    const started = data(demo.client.execute(demo.request({
      nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'search',
      params: { nameContains: 'WJ', status: 'offline', offlineHoursGreaterThan: 24 },
    }))).operation;
    await settle();
    const matched = operation(demo, started.id);
    expect(matched.status).toBe('succeeded');
    expect(matched.result).toEqual(fixture.devices.slice(0, 2));
    for (const device of fixture.devices.slice(0, 2)) {
      const detail = data(demo.client.execute(demo.request({
        nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'detail', params: { id: device.id },
      }))).operation;
      await settle();
      expect(operation(demo, detail.id)).toMatchObject({ status: 'succeeded', result: device });
    }
    expect(demo.getDevices()).toEqual(fixture.devices);
    expect(demo.getDeleteCalls()).toBe(0);
  });

  it('reports missing details as a business failure', async () => {
    const demo = createDeviceDemo();
    const node = target(demo);
    const started = data(demo.client.execute(demo.request({
      nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'detail', params: { id: 'missing' },
    }))).operation;
    await settle();
    expect(operation(demo, started.id)).toMatchObject({ status: 'failed', error: { code: 'BUSINESS_FAILED' } });
  });

  it('retains all seven devices while approval is pending and after it is refused', async () => {
    let decide!: (approved: boolean) => void;
    const demo = createDeviceDemo({ confirm: () => new Promise(resolve => { decide = resolve; }) });
    const started = data(demo.client.execute(deletion(demo))).operation;
    expect(started.status).toBe('pending_approval');
    await settle();
    expect(demo.getDevices()).toEqual(fixture.devices);
    expect(demo.getDeleteCalls()).toBe(0);
    expect(data(demo.client.query(demo.request({}))).nodes[0]!.state.devices).toEqual(fixture.devices);
    decide(false);
    await settle();
    expect(operation(demo, started.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_DENIED' } });
    expect(demo.getDevices()).toEqual(fixture.devices);
    expect(demo.getDeleteCalls()).toBe(0);
  });

  it('approves a single exact deletion and reuses its result after the state revision changes', async () => {
    const confirm = vi.fn(async () => true);
    const demo = createDeviceDemo({ confirm });
    const input = deletion(demo);
    const started = data(demo.client.execute(input)).operation;
    expect(data(demo.client.execute({ ...input, requestId: 'duplicate-pending' })).operation.id).toBe(started.id);
    const conflict = demo.client.execute({ ...input, params: { id: 'dev-wj-002' }, requestId: 'conflicting' });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'IDEMPOTENCY_CONFLICT' } });
    await settle();
    expect(operation(demo, started.id)).toMatchObject({ status: 'succeeded', result: { deletedId: 'dev-wj-001' } });
    expect(data(demo.client.execute({ ...input, requestId: 'duplicate-completed' })).operation.id).toBe(started.id);
    expect(demo.getDevices()).toEqual(fixture.devices.filter(device => device.id !== 'dev-wj-001'));
    expect(demo.getDeleteCalls()).toBe(1);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('deletes exactly once in full access without asking the user', async () => {
    const confirm = vi.fn(async () => false);
    const demo = createDeviceDemo({ approvalMode: 'full-access', confirm });
    expect(target(demo).actions.find(action => action.id === 'delete')!.requiresApproval).toBe(false);
    const input = deletion(demo);
    const started = data(demo.client.execute(input)).operation;
    expect(started.status).toBe('running');
    expect(data(demo.client.execute({ ...input, requestId: 'duplicate-running' })).operation.id).toBe(started.id);
    await settle();
    expect(operation(demo, started.id)).toMatchObject({ status: 'succeeded', result: { deletedId: 'dev-wj-001' } });
    expect(data(demo.client.execute({ ...input, requestId: 'duplicate-completed' })).operation.id).toBe(started.id);
    const remaining = fixture.devices.filter(device => device.id !== 'dev-wj-001');
    expect(demo.getDevices()).toEqual(remaining);
    expect(data(demo.client.query(demo.request({}))).nodes[0]!.state.devices).toEqual(remaining);
    expect(demo.getDeleteCalls()).toBe(1);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('rejects a forged approval and exposes no delete capability to a reader', async () => {
    const demo = createDeviceDemo();
    const input = deletion(demo);
    const forged = demo.client.execute({ ...input, confirmed: true } as ExecuteRequest);
    expect(forged).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
    const reader = demo.runtime.connect({ id: 'read-session', subject: 'reader', expiresAt: Date.now() + 60_000 });
    expect(data(reader.describe(demo.request({}))).nodes[0]!.actions.map(action => action.id)).toEqual(['search', 'detail']);
    expect(reader.execute(input)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const outsider = demo.runtime.connect({ id: 'outsider', subject: 'unknown', expiresAt: Date.now() + 60_000 });
    const found = outsider.describe(demo.request({}));
    if (found.ok) expect(found.data.nodes).toEqual([]);
    else expect(found.error.code).toBe('FORBIDDEN');
    expect(outsider.execute(input)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    await settle();
    expect(demo.getDevices()).toEqual(fixture.devices);
    expect(demo.getDeleteCalls()).toBe(0);
  });

  it.each(['unknown-before-write', 'unknown-after-write'] as const)('reconciles %s without retrying', async outcome => {
    const demo = createDeviceDemo({ outcome });
    const before = data(demo.client.query(demo.request({})));
    const input = deletion(demo);
    const started = data(demo.client.execute(input)).operation;
    await settle();
    expect(operation(demo, started.id)).toMatchObject({ status: 'unknown', error: { code: 'UNKNOWN_RESULT' } });
    expect(data(demo.client.execute({ ...input, requestId: 'retry-unknown' })).operation.id).toBe(started.id);
    expect(demo.getDeleteCalls()).toBe(1);
    expect(data(demo.client.query(demo.request({}))).nodes[0]!.state.devices).toEqual(fixture.devices);
    const actualDevices = outcome === 'unknown-after-write'
      ? fixture.devices.filter(device => device.id !== 'dev-wj-001')
      : fixture.devices;
    expect(demo.getDevices()).toEqual(actualDevices);
    demo.publishObservedState();
    const observed = data(demo.client.query(demo.request({})));
    expect(observed.nodes[0]!.state.devices).toEqual(actualDevices);
    expect(observed.cursor.revision).toBeGreaterThan(before.cursor.revision);
    expect(operation(demo, started.id).status).toBe('unknown');
    expect(demo.getDeleteCalls()).toBe(1);
  });
});
