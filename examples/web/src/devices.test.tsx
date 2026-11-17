// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntime, type ActionContext } from '@agent-ui-runtime/core';
import { RuntimeProvider } from '@agent-ui-runtime/react';
import fixture from '../../fixtures/devices.json' with { type: 'json' };
import { DeviceManager } from './DeviceManager.js';
import { createDeviceStore, filterDevices, type Device, type DeviceStore } from './devices.js';

afterEach(cleanup);

it('clears loading and reports a failed human query without exposing service errors', async () => {
  const runtime = createRuntime({ instanceId: 'failed-query', app: { id: 'web', name: 'Web' } });
  const store = { ...createDeviceStore(), query: async () => { throw new Error('private backend failure'); } };
  render(<RuntimeProvider runtime={runtime}><DeviceManager runtime={runtime} store={store} /></RuntimeProvider>);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '查询设备' })));
  expect(screen.getByRole('status').textContent).toBe('查询失败，请重试。');
  expect(screen.queryByText(/private backend/)).toBeNull();
});

it('uses the fixed task semantics and checks atomic versions and idempotency in the shared fixture service', () => {
  const store = createDeviceStore();
  expect(filterDevices(store.read().devices, { nameContains: 'WJ', status: 'offline', offlineHoursGreaterThan: 24 })).toEqual(fixture.devices.slice(0, 2));
  expect(store.remove('dev-wj-001', 0, 'one')).toEqual({ deletedId: 'dev-wj-001' });
  expect(store.remove('dev-wj-001', 0, 'one')).toEqual({ deletedId: 'dev-wj-001' });
  expect(() => store.remove('dev-wj-002', 0, 'one')).toThrow('Idempotency conflict');
  expect(() => store.remove('dev-wj-002', 0, 'two')).toThrow('Device version changed');
  expect(store.read().devices).toEqual(fixture.devices.filter(device => device.id !== 'dev-wj-001'));
});

it('keeps the latest human filter when async queries complete out of order, and publishes only committed state', async () => {
  const runtime = createRuntime({ instanceId: 'web-test', app: { id: 'web', name: 'Web' }, policy: () => ({ devices: { fields: ['devices', 'filters', 'loading'], actions: ['search'] } }) });
  const client = runtime.connect({ id: 'test', subject: 'operator', expiresAt: Date.now() + 60000 });
  const pending: ((devices: Device[]) => void)[] = [];
  const store = { ...createDeviceStore(), query: () => new Promise<Device[]>(resolve => pending.push(resolve)) };
  render(<RuntimeProvider runtime={runtime}><DeviceManager runtime={runtime} store={store} /></RuntimeProvider>);
  const input = screen.getByLabelText('名称包含');
  fireEvent.change(input, { target: { value: 'WJ' } });
  fireEvent.click(screen.getByRole('button', { name: '查询设备' }));
  fireEvent.change(input, { target: { value: 'AB' } });
  fireEvent.click(screen.getByRole('button', { name: '查询设备' }));
  const latest = fixture.devices.filter(device => device.id === 'dev-other');
  await act(async () => pending[1]!(latest));
  await act(async () => pending[0]!(fixture.devices.slice(0, 2)));
  expect(screen.getAllByRole('row')).toHaveLength(2);
  expect(screen.getByText('AB-Gateway')).toBeTruthy();
  expect(screen.queryByText('WJ-Gateway-01')).toBeNull();
  const snapshot = client.query({ protocolVersion: '0.1', requestId: 'observed', instanceId: runtime.instanceId });
  expect(snapshot).toMatchObject({ ok: true, data: { nodes: [{ state: { devices: latest, filters: { nameContains: 'AB' }, loading: false } }] } });
});

it('awaits native deletion and preserves the newest filter instead of publishing an old handler snapshot', async () => {
  const runtime = createRuntime({ instanceId: 'native-delete', app: { id: 'desktop', name: 'Desktop' },
    policy: () => ({ devices: { fields: ['devices', 'filters', 'total', 'businessVersion'], actions: ['delete'] } }), confirm: async () => true });
  const client = runtime.connect({ id: 'native-session', subject: 'operator', expiresAt: Date.now() + 60000 });
  const business = createDeviceStore();
  let complete!: () => void;
  const remove = vi.fn((id: string, version: number, key: string, context?: ActionContext) => new Promise<{ deletedId: string }>(resolve => {
    expect(context?.session.id).toBe('native-session');
    complete = () => resolve(business.remove(id, version, key));
  }));
  const store: DeviceStore = { ...business, remove };
  render(<RuntimeProvider runtime={runtime}><DeviceManager runtime={runtime} store={store} /></RuntimeProvider>);
  const base = { protocolVersion: '0.1' as const, instanceId: runtime.instanceId, requestId: 'native-request' };
  const discovered = client.describe(base);
  if (!discovered.ok) throw new Error(discovered.error.code);
  const node = discovered.data.nodes[0]!;
  client.execute({ ...base, nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'delete', params: { id: 'dev-wj-001' }, expectedRevision: runtime.revision, idempotencyKey: 'native-key' });
  await act(async () => { await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce()); });
  expect(business.read().devices).toHaveLength(7);
  fireEvent.change(screen.getByLabelText('名称包含'), { target: { value: 'AB' } });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '查询设备' })));
  await act(async () => complete());
  expect(screen.getAllByRole('row')).toHaveLength(2);
  expect(screen.getByText('AB-Gateway')).toBeTruthy();
  expect(client.query({ ...base, requestId: 'after-native' })).toMatchObject({ ok: true, data: { nodes: [{ state: { total: 6, businessVersion: 1, filters: { nameContains: 'AB' } } }] } });
});

it('uses the native human confirmation path and keeps data intact when it is cancelled or fails', async () => {
  const runtime = createRuntime({ instanceId: 'human-native', app: { id: 'desktop', name: 'Desktop' } });
  const store = createDeviceStore();
  const removeHuman = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('private native detail'));
  render(<RuntimeProvider runtime={runtime}><DeviceManager runtime={runtime} store={store} removeHuman={removeHuman} /></RuntimeProvider>);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '删除 dev-wj-001' })));
  expect(removeHuman).toHaveBeenCalledWith('dev-wj-001', 0);
  expect(store.read().devices).toHaveLength(7);
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '删除 dev-wj-001' })));
  expect(store.read().devices).toHaveLength(7);
  expect(screen.getByRole('status').textContent).toBe('数据有变化，请重新读取后再操作。');
  expect(screen.queryByText(/private native/)).toBeNull();
});
