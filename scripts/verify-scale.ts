import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import {
  createRuntime, type Cursor, type JsonObject, type Response,
} from '@agent-ui-runtime/core';

let sequence = 0;
const request = <T extends object>(instanceId: string, fields: T) => ({
  protocolVersion: '0.1' as const, requestId: `scale-${++sequence}`, instanceId, ...fields,
});
function data<T>(response: Response<T>): T {
  assert.ok(response.ok, JSON.stringify(response));
  return response.data;
}
function error(response: Response<unknown>, code: string): void {
  assert.equal(response.ok, false);
  if (!response.ok) assert.equal(response.error.code, code);
}

const items = Array.from({ length: 10_000 }, (_, id) => ({ id, label: `设备-${id}-中😀` }));
const runtime = createRuntime({
  instanceId: 'scale-list', app: { id: 'scale', name: 'Large list verification' },
  policy: () => ({ list: { fields: ['items'], actions: [] } }),
  limits: { maxStateBytes: 1024 * 1024, maxResponseBytes: 4096 },
});
const started = performance.now();
const list = runtime.registerNode({ id: 'list', role: 'list', description: '10,000 public rows', state: { items } });
const publishMs = performance.now() - started;
const client = runtime.connect({ id: 'scale-reader', subject: 'reader', expiresAt: Date.now() + 600_000 });
const discovered = data(client.describe(request(runtime.instanceId, {})));
assert.equal(discovered.nodes.length, 1);
error(client.query(request(runtime.instanceId, {})), 'RESPONSE_TOO_LARGE');
const received: JsonObject[] = [];
const latencies: number[] = [];
const responseBytes: number[] = [];
let offset = 0;
let cursor: Cursor | undefined;
let byteTruncatedPages = 0;
do {
  const before = performance.now();
  const response = client.query(request(runtime.instanceId, {
    nodeId: 'list', list: { field: 'items', offset, limit: 1000 },
    ...(cursor === undefined ? {} : { cursor }),
  }));
  latencies.push(performance.now() - before);
  const page = data(response);
  const rows = page.nodes[0]!.state.items as JsonObject[];
  const bytes = Buffer.byteLength(JSON.stringify(response));
  assert.ok(bytes <= 4096);
  responseBytes.push(bytes);
  assert.equal(page.page!.total, items.length);
  assert.equal(page.page!.offset, offset);
  assert.ok(rows.length > 0 && rows.length <= 100);
  if (cursor !== undefined) assert.deepEqual(page.cursor, cursor);
  received.push(...rows);
  assert.equal(page.truncated, received.length < items.length);
  if (page.truncated) {
    assert.equal(page.page!.nextOffset, offset + rows.length);
    if (rows.length < 100) byteTruncatedPages++;
  } else assert.equal(page.page!.nextOffset, undefined);
  offset = page.page!.nextOffset ?? items.length;
  cursor = page.cursor;
} while (offset < items.length);
assert.deepEqual(received, items);
assert.ok(byteTruncatedPages > 0, 'The UTF-8 byte limit must truncate before the row limit.');
list.update({ state: { items: items.slice(1) } });
error(client.query(request(runtime.instanceId, { nodeId: 'list', list: { field: 'items', offset: 1 }, cursor: cursor! })), 'CONFLICT');
error(client.changes(request(runtime.instanceId, { cursor: cursor! })), 'RESPONSE_TOO_LARGE');
list.unregister();
assert.equal(data(client.query(request(runtime.instanceId, {}))).nodes.length, 0);

function historyCheck(limits: { maxHistoryBatches?: number; maxHistoryBytes?: number }, updates: number, value: string) {
  const historyRuntime = createRuntime({
    instanceId: `history-${sequence}`, app: { id: 'history', name: 'History verification' },
    policy: () => ({ state: { fields: ['value'], actions: [] } }), limits,
  });
  const node = historyRuntime.registerNode({ id: 'state', role: 'region', description: 'History', state: { value: '' } });
  const reader = historyRuntime.connect({ id: 'history-reader', subject: 'reader', expiresAt: Date.now() + 600_000 });
  const old = data(reader.query(request(historyRuntime.instanceId, {}))).cursor;
  for (let i = 0; i < updates; i++) node.update({ state: { value: `${value}${i}` } });
  error(reader.changes(request(historyRuntime.instanceId, { cursor: old })), 'RESYNC_REQUIRED');
  const fresh = data(reader.query(request(historyRuntime.instanceId, {}))).cursor;
  const retained = data(reader.changes(request(historyRuntime.instanceId, {
    cursor: { ...fresh, revision: fresh.revision - 1 },
  })));
  assert.equal(retained.batches.length, 1);
  assert.equal(retained.truncated, false);
  if (limits.maxHistoryBatches !== undefined) {
    const boundary = data(reader.changes(request(historyRuntime.instanceId, {
      cursor: { ...fresh, revision: fresh.revision - limits.maxHistoryBatches }, limit: 2,
    })));
    assert.equal(boundary.batches.length, 2);
    assert.equal(boundary.truncated, true);
    const rest = data(reader.changes(request(historyRuntime.instanceId, { cursor: boundary.cursor })));
    assert.equal(rest.batches.length, limits.maxHistoryBatches - 2);
    assert.equal(rest.truncated, false);
  } else {
    error(reader.changes(request(historyRuntime.instanceId, {
      cursor: { ...fresh, revision: fresh.revision - 2 },
    })), 'RESYNC_REQUIRED');
  }
  node.unregister();
}
historyCheck({ maxHistoryBatches: 4 }, 20, 'small-');
historyCheck({ maxHistoryBytes: 2500 }, 20, '中'.repeat(500));

let now = 1000;
let calls = 0;
let observations = 0;
const resources = createRuntime({
  instanceId: 'scale-resources', app: { id: 'resources', name: 'Resource verification' }, now: () => now,
  policy: () => ({ root: { fields: ['value'], actions: ['write'] }, child: { fields: ['value'], actions: [] } }),
  limits: { maxNodes: 2, maxOperations: 2, maxPendingOperations: 1, operationTtlMs: 10, maxHistoryBatches: 2 },
});
const writer = resources.connect({ id: 'writer', subject: 'operator', expiresAt: 1_000_000 });
for (let cycle = 0; cycle < 30; cycle++) {
  const root = resources.registerNode({
    id: 'root', role: 'region', description: 'Remounted root', state: { value: cycle },
    actions: [{
      id: 'write', description: 'Count one write', sideEffect: true,
      inputSchema: { type: 'object', additionalProperties: false }, resultSchema: { type: 'integer' },
      handler: () => ++calls,
    }],
  });
  resources.registerNode({ id: 'child', parentId: 'root', role: 'item', description: 'Child', state: { value: cycle } });
  assert.throws(() => resources.registerNode({ id: 'extra', role: 'item', description: 'Over limit', state: {} }));
  const unsubscribe = resources.subscribe(() => observations++);
  root.update({ state: { value: cycle + 1 } });
  assert.equal(observations, cycle + 1);
  unsubscribe();
  const write = { nodeId: 'root', nodeInstanceId: root.instanceId, actionId: 'write', params: {}, expectedRevision: resources.revision };
  const firstRequest = request(resources.instanceId, { ...write, idempotencyKey: 'first' });
  const first = data(writer.execute(firstRequest)).operation;
  error(writer.execute(request(resources.instanceId, { ...write, idempotencyKey: 'pending-overflow' })), 'RESOURCE_LIMIT');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(data(writer.getOperation(request(resources.instanceId, { operationId: first.id }))).operation.status, 'succeeded');
  assert.equal(data(writer.execute({ ...firstRequest, requestId: `replay-${cycle}` })).operation.id, first.id);
  data(writer.execute(request(resources.instanceId, { ...write, idempotencyKey: 'second' })));
  await new Promise<void>(resolve => setImmediate(resolve));
  error(writer.execute(request(resources.instanceId, { ...write, idempotencyKey: 'capacity-overflow' })), 'RESOURCE_LIMIT');
  now += 11;
  error(writer.getOperation(request(resources.instanceId, { operationId: first.id })), 'NOT_FOUND');
  const reused = data(writer.execute(request(resources.instanceId, { ...write, idempotencyKey: 'first' }))).operation;
  assert.notEqual(reused.id, first.id);
  await new Promise<void>(resolve => setImmediate(resolve));
  root.unregister();
  assert.equal(data(writer.query(request(resources.instanceId, {}))).nodes.length, 0);
  assert.equal(observations, cycle + 1);
  now += 11;
}
assert.equal(calls, 90);
assert.equal(observations, 30);

latencies.sort((a, b) => a - b);
const report = {
  verified: true, measuredAt: new Date().toISOString(), node: process.version, platform: process.platform,
  rows: items.length, registeredListNodes: 1, pages: responseBytes.length, byteTruncatedPages,
  rowLimit: 100, stateLimitBytes: 1024 * 1024, responseLimitBytes: 4096, responseBytes: responseBytes.reduce((sum, n) => sum + n, 0),
  maxResponseBytes: Math.max(...responseBytes), publishMs,
  medianQueryMs: latencies[Math.floor(latencies.length / 2)], p95QueryMs: latencies[Math.ceil(latencies.length * 0.95) - 1],
  historyBatchLimit: 4, historyByteLimit: 2500, lifecycleCycles: 30, sideEffects: calls, duplicateSideEffects: 0,
  checks: ['complete-ordered-pagination', 'utf8-byte-bound', 'row-bound', 'stale-snapshot-conflict',
    'oversized-snapshot-and-batch', 'history-count-and-byte-eviction', 'change-continuation',
    'subtree-capacity-reuse', 'unsubscribe', 'pending-and-terminal-operation-caps', 'ttl-and-idempotency-release'],
};
await mkdir(new URL('../docs/verification/', import.meta.url), { recursive: true });
await writeFile(new URL('../docs/verification/p4-scale.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
