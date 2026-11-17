import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createRuntime, OperationUncertain } from '../packages/core/src/index.js';
import fixture from './fixtures/devices.json' with { type: 'json' };

const deviceSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    status: { enum: ['online', 'offline'] },
    lastSeenAt: { type: 'string' },
  },
  required: ['id', 'name', 'status', 'lastSeenAt'],
  additionalProperties: false,
};
const idSchema = {
  type: 'object',
  properties: { id: { type: 'string', minLength: 1 } },
  required: ['id'],
  additionalProperties: false,
};

type DemoOptions = {
  confirm?: Parameters<typeof createRuntime>[0]['confirm'];
  approvalMode?: Parameters<typeof createRuntime>[0]['approvalMode'];
  outcome?: 'success' | 'unknown-before-write' | 'unknown-after-write';
};

// Local fixture only; a real application must authorize and deduplicate in its service.
export function createDeviceDemo(options: DemoOptions = {}) {
  let devices = structuredClone(fixture.devices);
  let deleteCalls = 0;
  let requestSequence = 0;
  const runtime = createRuntime({
    instanceId: randomUUID(),
    app: { id: 'device-demo', name: 'Device manager' },
    policy: session => session.subject === 'operator'
      ? { devices: { fields: ['devices'], actions: ['search', 'detail', 'delete'] } }
      : session.subject === 'reader'
        ? { devices: { fields: ['devices'], actions: ['search', 'detail'] } }
        : {},
    confirm: options.confirm ?? (async () => true),
    ...(options.approvalMode === undefined ? {} : { approvalMode: options.approvalMode }),
  });
  const node = runtime.registerNode({
    id: 'devices',
    role: 'collection',
    description: 'Test devices; search uses a fixed reference time and case-sensitive names.',
    state: { devices },
    actions: [
      {
        id: 'search',
        description: 'Find devices by name, status and strictly greater offline duration.',
        inputSchema: {
          type: 'object',
          properties: {
            nameContains: { type: 'string' },
            status: { enum: ['online', 'offline'] },
            offlineHoursGreaterThan: { type: 'number', minimum: 0 },
          },
          required: ['nameContains', 'status', 'offlineHoursGreaterThan'],
          additionalProperties: false,
        },
        resultSchema: { type: 'array', items: deviceSchema },
        sideEffect: false,
        handler: (params: unknown) => {
          const query = params as { nameContains: string; status: string; offlineHoursGreaterThan: number };
          return devices.filter(device => device.name.includes(query.nameContains)
            && device.status === query.status
            && Date.parse(fixture.referenceTime) - Date.parse(device.lastSeenAt)
              > query.offlineHoursGreaterThan * 3_600_000)
            .sort((a, b) => a.id.localeCompare(b.id));
        },
      },
      {
        id: 'detail',
        description: 'Read one device by its stable ID.',
        inputSchema: idSchema,
        resultSchema: deviceSchema,
        sideEffect: false,
        handler: (params: unknown) => {
          const device = devices.find(item => item.id === (params as { id: string }).id);
          if (!device) throw new Error('Device not found');
          return device;
        },
      },
      {
        id: 'delete',
        description: 'Delete exactly one test device after trusted user confirmation.',
        inputSchema: idSchema,
        resultSchema: {
          type: 'object',
          properties: { deletedId: { type: 'string' } },
          required: ['deletedId'],
          additionalProperties: false,
        },
        sideEffect: true,
        requiresApproval: true,
        handler: (params: unknown) => {
          deleteCalls++;
          const { id } = params as { id: string };
          if (!devices.some(device => device.id === id)) throw new Error('Device not found');
          if (options.outcome === 'unknown-before-write') throw new OperationUncertain();
          devices = devices.filter(device => device.id !== id);
          if (options.outcome === 'unknown-after-write') throw new OperationUncertain();
          publishObservedState();
          return { deletedId: id };
        },
      },
    ],
  });
  function publishObservedState() {
    node.update({ state: { devices } });
  }
  function request<T extends object>(fields: T) {
    return {
      protocolVersion: '0.1' as const,
      requestId: `demo-${++requestSequence}`,
      instanceId: runtime.instanceId,
      ...fields,
    };
  }
  const client = runtime.connect({ id: 'operator-session', subject: 'operator', expiresAt: Date.now() + 60_000 });
  return {
    runtime, client, node, request, publishObservedState,
    getDevices: () => structuredClone(devices),
    getDeleteCalls: () => deleteCalls,
  };
}

async function main() {
  const demo = createDeviceDemo({ confirm: async request => {
    console.log('Trusted fixture confirmation:', request.actionId, request.params);
    return true;
  } });
  const discovery = demo.client.describe(demo.request({}));
  if (!discovery.ok) throw new Error(discovery.error.code);
  const target = discovery.data.nodes[0]!;
  const snapshot = demo.client.query(demo.request({ nodeId: target.id }));
  if (!snapshot.ok) throw new Error(snapshot.error.code);
  console.log('Discovered:', target.id, target.actions.map(action => action.id));
  const search = demo.client.execute(demo.request({
    nodeId: target.id, nodeInstanceId: target.instanceId, actionId: 'search',
    params: { nameContains: 'WJ', status: 'offline', offlineHoursGreaterThan: 24 },
  }));
  if (!search.ok) throw new Error(search.error.code);
  async function wait(operationId: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const response = demo.client.getOperation(demo.request({ operationId }));
      if (!response.ok) throw new Error(response.error.code);
      if (!['running', 'pending_approval'].includes(response.data.operation.status)) return response.data.operation;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    throw new Error('Fixture operation did not finish');
  }
  const found = await wait(search.data.operation.id);
  console.log('Matching devices:', found.result);
  if (found.status !== 'succeeded' || !Array.isArray(found.result)) throw new Error('Search failed');
  for (const item of found.result) {
    const detail = demo.client.execute(demo.request({
      nodeId: target.id, nodeInstanceId: target.instanceId, actionId: 'detail',
      params: { id: (item as { id: string }).id },
    }));
    if (!detail.ok) throw new Error(detail.error.code);
    console.log('Detail:', (await wait(detail.data.operation.id)).result);
  }
  const deletion = demo.client.execute(demo.request({
    nodeId: target.id, nodeInstanceId: target.instanceId, actionId: 'delete',
    params: { id: 'dev-wj-001' }, expectedRevision: snapshot.revision, idempotencyKey: 'delete-dev-wj-001',
  }));
  if (!deletion.ok) throw new Error(deletion.error.code);
  console.log('Submitted:', deletion.data.operation.status);
  console.log('Business result:', await wait(deletion.data.operation.id));
  console.log('Observed change:', demo.client.changes(demo.request({ cursor: snapshot.data.cursor })));
  if (demo.getDevices().length !== 6 || demo.getDeleteCalls() !== 1) throw new Error('Deletion assertion failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
