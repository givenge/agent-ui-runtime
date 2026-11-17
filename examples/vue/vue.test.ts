// @vitest-environment jsdom
import { createApp, nextTick, type App } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime, type Operation, type Response, type RuntimeOptions } from '@agent-ui-runtime/core';
import fixture from '../fixtures/devices.json' with { type: 'json' };
import { createDeviceStore, type Device } from '../web/src/devices.js';
import { DeviceManager } from './DeviceManager.js';

const mounted: { app: App; element: HTMLElement }[] = [];
afterEach(() => { for (const item of mounted.splice(0)) { item.app.unmount(); item.element.remove(); } });

function data<T>(response: Response<T>): T {
  if (!response.ok) throw new Error(response.error.code);
  return response.data;
}
function setup(confirm: RuntimeOptions['confirm'] = async () => false, store = createDeviceStore()) {
  const runtime = createRuntime({
    instanceId: crypto.randomUUID(), app: { id: 'vue-test', name: 'Vue test' },
    policy: () => ({ devices: { fields: ['filters', 'devices', 'total', 'loading', 'businessVersion'], actions: ['search', 'detail', 'delete'] } }),
    confirm,
  });
  const client = runtime.connect({ id: 'operator-session', subject: 'operator', expiresAt: Date.now() + 60000 });
  let sequence = 0;
  const request = () => ({ protocolVersion: '0.1' as const, instanceId: runtime.instanceId, requestId: `vue-${++sequence}` });
  function mount() {
    const element = document.createElement('div');
    document.body.append(element);
    const app = createApp(DeviceManager, { runtime, client, store });
    app.mount(element);
    const item = { app, element };
    mounted.push(item);
    return item;
  }
  function target() {
    const node = data(client.describe(request())).nodes[0]!;
    return { nodeId: node.id, nodeInstanceId: node.instanceId };
  }
  async function finish(id: string): Promise<Operation> {
    let operation = data(client.getOperation({ ...request(), operationId: id })).operation;
    await vi.waitFor(() => {
      operation = data(client.getOperation({ ...request(), operationId: id })).operation;
      expect(['pending_approval', 'running']).not.toContain(operation.status);
    }, { interval: 1 });
    await nextTick();
    return operation;
  }
  return { runtime, client, store, request, mount, target, finish };
}

it('uses the same five methods and publishes Vue state only after the corresponding DOM commit', async () => {
  const demo = setup();
  const { element } = demo.mount();
  expect(Object.keys(demo.client)).toEqual(['describe', 'query', 'execute', 'changes', 'getOperation']);
  const before = demo.client.query(demo.request());
  const cursor = data(before).cursor;
  expect(data(before).nodes[0]!.state.total).toBe(7);
  expect(element.querySelectorAll('tbody tr')).toHaveLength(7);
  const commits: number[] = [];
  const unsubscribe = demo.runtime.subscribe(() => {
    const state = data(demo.client.query(demo.request())).nodes[0]!.state;
    const count = (state.devices as Device[]).length;
    expect(element.querySelectorAll('tbody tr')).toHaveLength(count);
    commits.push(count);
  });
  const search = data(demo.client.execute({ ...demo.request(), ...demo.target(), actionId: 'search',
    params: { nameContains: 'WJ', status: 'offline', offlineHoursGreaterThan: 24 } })).operation;
  expect(data(demo.client.query(demo.request())).nodes[0]!.state.filters).toMatchObject({ nameContains: '' });
  expect((await demo.finish(search.id)).result).toEqual(fixture.devices.slice(0, 2));
  expect(commits).toContain(2);
  for (const device of fixture.devices.slice(0, 2)) {
    const detail = data(demo.client.execute({ ...demo.request(), ...demo.target(), actionId: 'detail', params: { id: device.id } })).operation;
    expect((await demo.finish(detail.id)).result).toEqual(device);
    expect(element.querySelector('aside')?.textContent).toContain(device.name);
  }
  const input = element.querySelector('input')!;
  input.value = 'AB';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  element.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(element.querySelector('[role=status]')?.textContent).toBe('succeeded'), { interval: 1 });
  expect(data(demo.client.query(demo.request())).nodes[0]!.state.filters).toMatchObject({ nameContains: 'AB' });
  expect(element.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(element.querySelector('tbody')?.textContent).toContain('AB-Gateway');
  const changes = data(demo.client.changes({ ...demo.request(), cursor }));
  expect(changes.batches.length).toBeGreaterThan(0);
  expect(JSON.stringify(changes.batches)).toContain('AB-Gateway');
  unsubscribe();
});

it('keeps the newest reactive filter when async results arrive out of order', async () => {
  const pending: ((devices: Device[]) => void)[] = [];
  const store = { ...createDeviceStore(), query: () => new Promise<Device[]>(resolve => pending.push(resolve)) };
  const demo = setup(undefined, store);
  const { element } = demo.mount();
  const first = data(demo.client.execute({ ...demo.request(), ...demo.target(), actionId: 'search', params: { nameContains: 'WJ', status: 'all', offlineHoursGreaterThan: 0 } })).operation;
  await vi.waitFor(() => expect(pending).toHaveLength(1), { interval: 1 });
  const second = data(demo.client.execute({ ...demo.request(), ...demo.target(), actionId: 'search', params: { nameContains: 'AB', status: 'all', offlineHoursGreaterThan: 0 } })).operation;
  await vi.waitFor(() => expect(pending).toHaveLength(2), { interval: 1 });
  const latest = fixture.devices.filter(device => device.id === 'dev-other');
  pending[1]!(latest);
  expect((await demo.finish(second.id)).result).toEqual(latest);
  pending[0]!(fixture.devices.slice(0, 2));
  await demo.finish(first.id);
  expect(element.querySelectorAll('tbody tr')).toHaveLength(1);
  expect(element.querySelector('tbody')?.textContent).toContain('AB-Gateway');
  expect(data(demo.client.query(demo.request())).nodes[0]!.state).toMatchObject({ filters: { nameContains: 'AB' }, devices: latest, loading: false });
});

it('rejects approval without deleting, then approves exactly once using the latest reactive business state', async () => {
  let decide!: (approved: boolean) => void;
  const confirm = vi.fn(() => new Promise<boolean>(resolve => { decide = resolve; }));
  const store = createDeviceStore();
  const remove = vi.spyOn(store, 'remove');
  const demo = setup(confirm, store);
  demo.mount();
  const search = data(demo.client.execute({ ...demo.request(), ...demo.target(), actionId: 'search', params: { nameContains: 'WJ', status: 'offline', offlineHoursGreaterThan: 24 } })).operation;
  await demo.finish(search.id);
  const input = { ...demo.request(), ...demo.target(), actionId: 'delete', params: { id: 'dev-wj-001' }, expectedRevision: demo.runtime.revision, idempotencyKey: 'denied' };
  expect(demo.client.execute({ ...input, confirmed: true } as typeof input)).toMatchObject({ ok: false, error: { code: 'INVALID_REQUEST' } });
  expect(confirm).not.toHaveBeenCalled();
  const rejected = data(demo.client.execute(input)).operation;
  expect(rejected.status).toBe('pending_approval');
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce(), { interval: 1 });
  expect(remove).not.toHaveBeenCalled();
  decide(false);
  expect(await demo.finish(rejected.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_DENIED' } });
  expect(store.read().devices).toHaveLength(7);
  const approvedInput = { ...input, requestId: 'approved', idempotencyKey: 'approved' };
  const approved = data(demo.client.execute(approvedInput)).operation;
  await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(2), { interval: 1 });
  decide(true);
  expect(await demo.finish(approved.id)).toMatchObject({ status: 'succeeded', result: { deletedId: 'dev-wj-001' } });
  expect(data(demo.client.execute({ ...approvedInput, requestId: 'replay' })).operation.id).toBe(approved.id);
  expect(remove).toHaveBeenCalledOnce();
  expect(store.read().devices).toEqual(fixture.devices.filter(device => device.id !== 'dev-wj-001'));
  expect(data(demo.client.query(demo.request())).nodes[0]!.state).toMatchObject({ devices: [fixture.devices[1]], total: 6, businessVersion: 1 });
});

it('unregisters on unmount, cancels stale approval and creates a new node instance on remount', async () => {
  let decide!: (approved: boolean) => void;
  const demo = setup(() => new Promise(resolve => { decide = resolve; }));
  const first = demo.mount();
  const target = demo.target();
  const before = demo.client.query(demo.request());
  const pending = data(demo.client.execute({ ...demo.request(), ...target, actionId: 'delete', params: { id: 'dev-wj-001' }, expectedRevision: demo.runtime.revision, idempotencyKey: 'unmount' })).operation;
  await vi.waitFor(() => expect(decide).toBeTypeOf('function'), { interval: 1 });
  first.app.unmount();
  mounted.splice(mounted.indexOf(first), 1);
  first.element.remove();
  expect(data(demo.client.describe(demo.request())).nodes).toHaveLength(0);
  decide(true);
  expect(await demo.finish(pending.id)).toMatchObject({ status: 'failed', error: { code: 'STALE_INSTANCE' } });
  expect(demo.store.read().devices).toHaveLength(7);
  demo.mount();
  expect(demo.target().nodeInstanceId).not.toBe(target.nodeInstanceId);
  expect(demo.client.execute({ ...demo.request(), ...target, actionId: 'detail', params: { id: 'dev-wj-001' } })).toMatchObject({ ok: false, error: { code: 'STALE_INSTANCE' } });
  const changes = data(demo.client.changes({ ...demo.request(), cursor: data(before).cursor }));
  expect(changes.batches.flatMap(batch => batch.events).map(event => event.type)).toEqual(['removed', 'added']);
  const detail = data(demo.client.execute({ ...demo.request(), ...demo.target(), actionId: 'detail', params: { id: 'dev-wj-001' } })).operation;
  expect((await demo.finish(detail.id)).result).toEqual(fixture.devices[0]);
});
