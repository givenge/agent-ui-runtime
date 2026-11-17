import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Response } from '@agent-ui-runtime/core';
import fixture from '../fixtures/devices.json' with { type: 'json' };
import { connectAgent } from '../web/bridge/agent.js';
import { startDemoBridge } from '../web/server.js';

const executable = resolve(process.argv[2] ?? fileURLToPath(new URL('../tauri/src-tauri/target/release/agent-ui-runtime-tauri', import.meta.url)));
await access(executable);
const binarySha256 = createHash('sha256').update(await readFile(executable)).digest('hex');
const bridge = await startDemoBridge(0);
const child = spawn(executable, [], {
  env: { ...process.env, AGENT_UI_BRIDGE_FILE: bridge.appFile, AGENT_UI_APPROVAL_MODE: 'full-access' },
  stdio: ['ignore', 'ignore', 'pipe'], detached: process.platform !== 'win32',
});
let startupError: Error | undefined;
child.on('error', error => { startupError = error; });
child.stderr.resume();
const exited = new Promise<void>(resolveExit => child.once('close', () => resolveExit()));
let binding: Awaited<ReturnType<typeof connectAgent>> | undefined;
let reader: Awaited<ReturnType<typeof connectAgent>> | undefined;
let sequence = 0;
let report: Record<string, unknown> | undefined;
const transcript: { method: string; request: unknown; response: unknown; elapsedMs: number; responseBytes: number }[] = [];
const request = <T extends object>(fields: T) => ({
  protocolVersion: '0.1' as const, instanceId: binding!.instanceId, requestId: `tauri-full-${++sequence}`, ...fields,
});
async function measured<T>(method: string, input: unknown, call: () => Promise<Response<T>>) {
  const started = performance.now();
  const response = await call();
  transcript.push({ method, request: input, response, elapsedMs: performance.now() - started,
    responseBytes: Buffer.byteLength(JSON.stringify(response)) });
  return response;
}
function data<T>(response: Response<T>): T {
  assert.ok(response.ok, JSON.stringify(response));
  return response.data;
}
const ordered = (devices: unknown[]) => [...devices].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
try {
  const credentials = JSON.parse(await readFile(bridge.operatorFile, 'utf8')) as { url: string; token: string };
  const deadline = Date.now() + 45_000;
  while (!binding && Date.now() < deadline) {
    if (startupError || child.exitCode !== null || child.signalCode !== null) throw new Error('The native Tauri host failed to start.');
    try { binding = await connectAgent(credentials); }
    catch { await new Promise(resolveWait => setTimeout(resolveWait, 200)); }
  }
  assert.ok(binding, 'The native Tauri WebView did not bind to the authenticated bridge.');
  const initialRequest = request({ nodeId: 'devices' });
  const initialResponse = await measured('query', initialRequest, () => binding!.client.query(initialRequest));
  const initial = data(initialResponse).nodes[0]!;
  assert.equal(initial.state.total, 7);
  assert.equal(initial.state.businessVersion, 0);
  assert.deepEqual(ordered(initial.state.devices as unknown[]), ordered(fixture.devices));
  const describeRequest = request({ nodeId: 'devices' });
  const discovered = data(await measured('describe', describeRequest, () => binding!.client.describe(describeRequest)));
  assert.ok(discovered.nodes[0]!.actions.some(action => action.id === 'delete'));
  const input = request({ nodeId: initial.id, nodeInstanceId: initial.instanceId, actionId: 'delete',
    params: { id: 'dev-wj-001' }, expectedRevision: initialResponse.revision, idempotencyKey: 'tauri-full-access' });
  reader = await connectAgent(JSON.parse(await readFile(bridge.readerFile, 'utf8')) as { url: string; token: string });
  const denied = await measured('execute:reader', input, () => reader!.client.execute(input));
  assert.ok(!denied.ok);
  assert.equal(denied.error.code, 'FORBIDDEN');
  const submitted = data(await measured('execute', input, () => binding!.client.execute(input))).operation;
  assert.ok(['pending_approval', 'running'].includes(submitted.status));
  let operation = submitted;
  const operationDeadline = Date.now() + 20_000;
  while (['pending_approval', 'running'].includes(operation.status) && Date.now() < operationDeadline) {
    const operationRequest = request({ operationId: operation.id });
    operation = data(await measured('getOperation', operationRequest, () => binding!.client.getOperation(operationRequest))).operation;
    if (['pending_approval', 'running'].includes(operation.status)) await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  assert.equal(operation.status, 'succeeded', 'A configured full-access operation must finish without native user input.');
  assert.deepEqual(operation.result, { deletedId: 'dev-wj-001' });
  let finalResponse = await measured('query', initialRequest, () => binding!.client.query(initialRequest));
  const observationDeadline = Date.now() + 5000;
  while (data(finalResponse).nodes[0]!.state.total !== 6 && Date.now() < observationDeadline) {
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
    const next = request({ nodeId: 'devices' });
    finalResponse = await measured('query', next, () => binding!.client.query(next));
  }
  const final = data(finalResponse).nodes[0]!;
  const expected = fixture.devices.filter(device => device.id !== 'dev-wj-001');
  assert.equal(final.state.total, 6);
  assert.equal(final.state.businessVersion, 1);
  assert.deepEqual(ordered(final.state.devices as unknown[]), ordered(expected));
  const changesRequest = request({ cursor: data(initialResponse).cursor });
  const changes = data(await measured('changes', changesRequest, () => binding!.client.changes(changesRequest)));
  assert.equal(changes.cursor.revision, finalResponse.revision);
  assert.ok(changes.batches.some(batch => batch.events.some(event => event.type !== 'removed'
    && event.node.state.total === 6 && event.node.state.businessVersion === 1)));
  const replayRequest = { ...input, requestId: 'tauri-full-replay' };
  const replay = data(await measured('execute', replayRequest, () => binding!.client.execute(replayRequest))).operation;
  assert.deepEqual(replay, operation);
  const afterReplayRequest = request({ nodeId: 'devices' });
  const afterReplay = data(await measured('query', afterReplayRequest, () => binding!.client.query(afterReplayRequest))).nodes[0]!;
  assert.equal(afterReplay.state.total, 6);
  assert.equal(afterReplay.state.businessVersion, 1);
  assert.deepEqual(ordered(afterReplay.state.devices as unknown[]), ordered(expected));
  report = {
    verified: true, measuredAt: new Date().toISOString(), host: 'Tauri', platform: process.platform,
    executable, binarySha256, approvalMode: 'full-access', ui: 'native Tauri WKWebView and Rust host',
    userActions: [], uiAutomationUsed: false, initialStatus: submitted.status, operation,
    readerDeleteError: denied.error.code, finalTotal: 6, finalBusinessVersion: 1, replaySameOperation: true,
    duplicateSideEffects: 0, calls: transcript.length,
    responseBytes: transcript.reduce((sum, entry) => sum + entry.responseBytes, 0), transcript,
  };
} finally {
  await Promise.allSettled([binding?.close(), reader?.close(), bridge.close()]);
  child.kill('SIGTERM');
  const timeout = setTimeout(() => {
    try {
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { child.kill('SIGKILL'); }
  }, 2000);
  try { await exited; } finally { clearTimeout(timeout); }
}
await assert.rejects(access(bridge.appFile));
assert.ok(report);
report.cleanupVerified = true;
await mkdir(new URL('../../docs/verification/', import.meta.url), { recursive: true });
await writeFile(new URL('../../docs/verification/approval-tauri.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ verified: true, host: 'Tauri', userActions: 0, finalTotal: 6, finalBusinessVersion: 1,
  duplicateSideEffects: 0, calls: transcript.length, cleanupVerified: true }, null, 2));
