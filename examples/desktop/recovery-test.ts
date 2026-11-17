import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Cursor, QueryData, Response } from '@agent-ui-runtime/core';
import { connectAgent } from '../web/bridge/agent.js';
import fixture from '../fixtures/devices.json' with { type: 'json' };

const [host, operatorFile] = process.argv.slice(2);
assert.ok(host === 'Electron' || host === 'Tauri');
assert.ok(operatorFile);
const credentials = JSON.parse(await readFile(operatorFile, 'utf8')) as { url: string; token: string };
let binding = await connectAgent(credentials);
let serial = 0;
const request = (fields: Record<string, unknown> = {}) => ({ protocolVersion: '0.1' as const, requestId: `native-recovery-${++serial}`, instanceId: binding.instanceId, ...fields });
const before = await binding.client.query(request());
assert.ok(before.ok);
const oldCursor: Cursor = before.data.cursor;
const expected = fixture.devices.filter(item => item.id !== 'dev-wj-001').sort((a, b) => a.id.localeCompare(b.id));
const check = (response: Response<QueryData>) => {
  assert.ok(response.ok);
  const devices = response.data.nodes[0]?.state.devices;
  assert.ok(Array.isArray(devices));
  const ordered = (values: unknown[]) => [...values].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  assert.deepEqual(ordered(devices), ordered(expected));
  assert.equal(response.data.nodes[0]?.state.total, 6);
  assert.equal(response.data.nodes[0]?.state.businessVersion, 1);
};
check(before);
console.log(JSON.stringify({ host, readyForReload: true, oldInstanceId: binding.instanceId }));
process.stdin.setEncoding('utf8');
let controls = Promise.resolve();
process.stdin.on('data', input => {
  for (const command of String(input).trim().split('\n')) controls = controls.then(async () => {
    assert.equal(command, 'reloaded');
    let disconnected = false;
    try { await binding.client.query(request()); } catch { disconnected = true; }
    assert.ok(disconnected, 'The old native document binding must be revoked.');
    await binding.close();
    binding = await connectAgent(credentials);
    assert.notEqual(binding.instanceId, oldCursor.instanceId);
    const invalid = await binding.client.changes({ ...request(), cursor: oldCursor });
    assert.ok(!invalid.ok);
    assert.equal(invalid.error.code, 'RESYNC_REQUIRED');
    const after = await binding.client.query(request());
    check(after);
    const readerCredentials = JSON.parse(await readFile(join(dirname(operatorFile), 'reader.json'), 'utf8')) as { url: string; token: string };
    const reader = await connectAgent(readerCredentials);
    try {
      const snapshot = await reader.client.query({ ...request(), instanceId: reader.instanceId });
      check(snapshot);
      assert.ok(snapshot.ok);
      const node = snapshot.data.nodes[0]!;
      const denied = await reader.client.execute({ ...request(), instanceId: reader.instanceId, nodeId: node.id, nodeInstanceId: node.instanceId,
        actionId: 'delete', params: { id: 'dev-wj-002' }, expectedRevision: snapshot.revision, idempotencyKey: 'reader-native-denial' });
      assert.ok(!denied.ok);
      assert.equal(denied.error.code, 'FORBIDDEN');
      check(await reader.client.query({ ...request(), instanceId: reader.instanceId }));
    } finally { await reader.close(); }
    await mkdir('docs/verification', { recursive: true });
    await writeFile(`docs/verification/p3-${host.toLowerCase()}-recovery.json`, JSON.stringify({ host, verified: true,
      oldCursor, newInstanceId: binding.instanceId, oldBindingRevoked: disconnected, resyncError: invalid.error.code,
      readerDeleteError: 'FORBIDDEN', snapshot: after }, null, 2) + '\n');
    await binding.close();
    console.log('Native reload, resynchronization and Reader denial verified.');
    process.exit(0);
  }).catch(error => { console.error(error); process.exitCode = 1; void binding.close().finally(() => process.exit(1)); });
});
