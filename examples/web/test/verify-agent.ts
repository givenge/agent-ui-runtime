import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ChangesData, OperationData, QueryData, Response } from '@agent-ui-runtime/core';
import fixture from '../../fixtures/devices.json' with { type: 'json' };

type Entry = {
  method: string;
  arguments: Record<string, unknown>;
  response: Response<Partial<ChangesData & OperationData & QueryData>>;
  elapsedMs: number;
  responseBytes: number;
};
const report = JSON.parse(await readFile(process.argv[2] ?? new URL('../../../docs/verification/p2-agent-transcript.json', import.meta.url), 'utf8'));
assert.equal(report.sourceProvidedToAgent, false);
assert.deepEqual(report.userActions, ['filter', 'deny', 'approve']);
assert.ok(Array.isArray(report.transcript) && report.transcript.length > 0);
const entries: Entry[] = report.transcript;
for (const entry of entries) {
  assert.equal(typeof entry.response.ok, 'boolean', JSON.stringify(entry.response));
  assert.ok(Number.isFinite(entry.elapsedMs) && entry.elapsedMs >= 0);
  assert.equal(entry.responseBytes, Buffer.byteLength(JSON.stringify(entry.response)));
}
const data = (entry: Entry) => entry.response.ok ? entry.response.data : {};
const completed = entries.filter(entry => entry.method === 'getOperation' && data(entry).operation?.status === 'succeeded');
const matches = fixture.devices.slice(0, 2);
assert.ok(completed.some(entry => data(entry).operation?.actionId === 'search'
  && isDeepStrictEqual(data(entry).operation?.result, matches)), 'Agent must query the exact WJ matches.');
for (const device of matches) assert.ok(completed.some(entry => data(entry).operation?.actionId === 'detail'
  && isDeepStrictEqual(data(entry).operation?.result, device)), `Missing detail: ${device.id}`);
assert.ok(entries.some(entry => entry.method === 'changes' && data(entry).batches?.some(batch => batch.events.some(event =>
  event.type !== 'removed' && (event.node.state.filters as { nameContains?: string })?.nameContains === 'AB'))), 'Agent must read the human filter change.');
assert.ok(entries.some(entry => entry.method === 'query' && data(entry).nodes?.some(node =>
  isDeepStrictEqual(node.state.filters, { nameContains: 'AB', status: 'offline', offlineHoursGreaterThan: 24 })
  && node.state.loading === false && isDeepStrictEqual(node.state.devices, [fixture.devices.find(device => device.id === 'dev-other')]))), 'The human filter must return only AB-Gateway.');

const denied = entries.findIndex(entry => data(entry).operation?.actionId === 'delete'
  && data(entry).operation?.error?.code === 'APPROVAL_DENIED');
const approved = entries.findIndex(entry => entry.method === 'getOperation' && data(entry).operation?.actionId === 'delete'
  && data(entry).operation?.status === 'succeeded');
assert.ok(denied >= 0 && approved > denied, 'Both confirmation outcomes must be observed.');
assert.equal(data(entries[denied]!).operation?.status, 'failed');
assert.deepEqual(data(entries[approved]!).operation?.result, { deletedId: 'dev-wj-001' });
const deniedSubmission = entries.findIndex(entry => entry.method === 'execute'
  && data(entry).operation?.id === data(entries[denied]!).operation?.id);
assert.ok(deniedSubmission >= 0 && deniedSubmission < denied);
assert.ok(entries.slice(deniedSubmission + 1, approved).some(entry => entry.method === 'query' && data(entry).nodes?.some(node =>
  entry.response.revision === data(entries[denied]!).operation?.observedRevision
  && node.state.total === 7 && node.state.businessVersion === 0)), 'Denial must preserve all seven devices.');
assert.ok(completed.some(entry => entries.indexOf(entry) > denied && entries.indexOf(entry) < approved
  && data(entry).operation?.actionId === 'detail' && isDeepStrictEqual(data(entry).operation?.result, matches[0])), 'The rejected delete target must remain unchanged.');
const approvedId = data(entries[approved]!).operation!.id;
const replays = entries.filter(entry => entry.method === 'execute' && data(entry).operation?.id === approvedId);
assert.equal(replays.length, 2, 'Approved delete must be replayed once with the original key.');
assert.equal(typeof replays[0]!.arguments.idempotencyKey, 'string');
assert.deepEqual({ ...replays[1]!.arguments, requestId: replays[0]!.arguments.requestId }, replays[0]!.arguments);
assert.deepEqual(data(replays[1]!).operation, data(entries[approved]!).operation);
const expected = fixture.devices.filter(device => device.id !== 'dev-wj-001').sort((a, b) => a.id.localeCompare(b.id));
assert.ok(entries.slice(approved + 1).some(entry => entry.method === 'query' && data(entry).nodes?.some(node =>
  node.state.total === 6 && node.state.businessVersion === 1
  && isDeepStrictEqual(node.state.devices, expected))), 'Only the specified device may be deleted once.');

const times = entries.map(entry => entry.elapsedMs).sort((a, b) => a - b);
console.log(JSON.stringify({
  verified: true, runtimeToolCalls: entries.length, duplicateSideEffects: 0,
  runtimeErrors: entries.flatMap(entry => entry.response.ok ? [] : [entry.response.error.code]),
  responseBytes: entries.reduce((total, entry) => total + entry.responseBytes, 0),
  maxResponseBytes: Math.max(...entries.map(entry => entry.responseBytes)),
  medianTransportMs: (times[Math.floor((times.length - 1) / 2)]! + times[Math.floor(times.length / 2)]!) / 2,
  p95TransportMs: times[Math.ceil(times.length * 0.95) - 1],
}, null, 2));
