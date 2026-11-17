import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { _electron, expect } from '@playwright/test';
import type { ExecuteRequest, Operation, QueryData, Response } from '@agent-ui-runtime/core';
import { startDemoBridge } from '../web/server.js';
import { connectAgent } from '../web/bridge/agent.js';
import fixture from '../fixtures/devices.json' with { type: 'json' };

const root = fileURLToPath(new URL('../../', import.meta.url));
const bridge = await startDemoBridge(0);
const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
let application: Awaited<ReturnType<typeof _electron.launch>> | undefined;
let operator: Awaited<ReturnType<typeof connectAgent>> | undefined;
let reader: Awaited<ReturnType<typeof connectAgent>> | undefined;
let serial = 0;
let requests = 0;
let responseBytes = 0;
function success<T>(response: Response<T>): T {
  assert.ok(response.ok, JSON.stringify(response));
  return response.data;
}
async function call<T>(execute: () => Promise<Response<T>>): Promise<Response<T>> {
  const response = await execute();
  requests++;
  responseBytes += Buffer.byteLength(JSON.stringify(response));
  return response;
}
function request<T extends object>(fields: T) {
  assert.ok(operator);
  return { protocolVersion: '0.1' as const, requestId: `native-mode-${++serial}`, instanceId: operator.instanceId, ...fields };
}

try {
  application = await _electron.launch({ args: ['examples/electron'], cwd: root, env: {
    ...environment, AGENT_UI_BRIDGE_FILE: bridge.appFile, AGENT_UI_APPROVAL_MODE: 'full-access',
  } });
  const page = await application.firstWindow();
  await application.evaluate(({ dialog }) => {
    const state = { calls: 0 };
    (globalThis as typeof globalThis & { approvalDialogCheck: typeof state }).approvalDialogCheck = state;
    dialog.showMessageBox = async () => { state.calls++; throw new Error('A full-access Agent operation must not show a dialog.'); };
  });
  await page.getByText('Electron 宿主已连接', { exact: false }).waitFor();
  assert.equal(await page.locator('tbody tr').count(), 7);
  operator = await connectAgent(JSON.parse(await readFile(bridge.operatorFile, 'utf8')));
  reader = await connectAgent(JSON.parse(await readFile(bridge.readerFile, 'utf8')));
  assert.equal(reader.instanceId, operator.instanceId);
  await page.getByText('2 个会话', { exact: false }).waitFor();

  const discovered = success(await call(() => operator!.client.describe(request({}))));
  const node = discovered.nodes.find(node => node.id === 'devices');
  assert.ok(node);
  const initial = await call(() => operator!.client.query(request({ nodeId: node.id })));
  assert.equal(success(initial).nodes[0]!.state.total, 7);
  const deletion: ExecuteRequest = request({ nodeId: node.id, nodeInstanceId: node.instanceId, actionId: 'delete',
    params: { id: 'dev-wj-001' }, expectedRevision: initial.revision, idempotencyKey: 'native-full-access-delete' });
  const readerDescription = success(await call(() => reader!.client.describe(request({}))));
  assert.ok(readerDescription.nodes.every(node => node.actions.every(action => action.id !== 'delete')));
  const denied = await call(() => reader!.client.execute({ ...deletion, requestId: 'reader-delete' }));
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.error.code, 'FORBIDDEN');
  const forged = await call(() => operator!.client.execute({ ...deletion, requestId: 'forged-mode', approvalMode: 'full-access' } as ExecuteRequest));
  assert.equal(forged.ok, false);
  if (!forged.ok) assert.equal(forged.error.code, 'INVALID_REQUEST');
  assert.equal(success(await call(() => operator!.client.query(request({ nodeId: node.id })))).nodes[0]!.state.total, 7);

  const submitted = success(await call(() => operator!.client.execute(deletion))).operation;
  assert.equal(submitted.status, 'pending_approval');
  let operation: Operation | undefined;
  await expect.poll(async () => {
    operation = success(await call(() => operator!.client.getOperation(request({ operationId: submitted.id })))).operation;
    return operation.status;
  }, { timeout: 10_000, intervals: [25, 50, 100] }).not.toMatch(/^(pending_approval|running)$/);
  assert.equal(operation!.status, 'succeeded');
  assert.deepEqual(operation!.result, { deletedId: 'dev-wj-001' });
  const replayed = success(await call(() => operator!.client.execute({ ...deletion, requestId: 'native-mode-replay' }))).operation;
  assert.equal(replayed.id, submitted.id);
  assert.equal(replayed.status, 'succeeded');
  let snapshot: QueryData | undefined;
  await expect.poll(async () => {
    snapshot = success(await call(() => operator!.client.query(request({ nodeId: node.id }))));
    return snapshot.nodes[0]!.state.total;
  }, { timeout: 10_000 }).toBe(6);
  const state = snapshot!.nodes[0]!.state;
  assert.equal(state.businessVersion, 1);
  assert.deepEqual(state.devices, fixture.devices.filter(device => device.id !== 'dev-wj-001').sort((a, b) => a.id.localeCompare(b.id)));
  await expect(page.locator('tbody tr')).toHaveCount(6);
  const native = await page.evaluate(() => window.desktopHost.snapshot());
  assert.equal(native.version, 1);
  assert.deepEqual(native.devices, fixture.devices.filter(device => device.id !== 'dev-wj-001'));
  const dialogs = await application.evaluate(() => (globalThis as typeof globalThis & { approvalDialogCheck: { calls: number } }).approvalDialogCheck.calls);
  assert.equal(dialogs, 0);
  const report = { verified: true, recordedAt: new Date().toISOString(), host: 'Electron', platform: process.platform,
    mode: 'full-access', actualNativeProcess: true, nativeDialogCalls: dialogs, runtimeCalls: requests, responseBytes,
    initialTotal: 7, finalTotal: 6, finalBusinessVersion: 1, duplicateSideEffects: 0,
    readerDenied: true, agentModeClaimRejected: true, operationId: submitted.id, replayedOperationId: replayed.id,
    checks: ['authenticated bridge to Renderer and Main', 'native automatic approval without dialog', 'exact single deletion',
      'same-key replay', 'reader authorization', 'agent mode claim rejected', 'native and public state agreement'] };
  await mkdir(new URL('../../docs/verification/', import.meta.url), { recursive: true });
  await writeFile(new URL('../../docs/verification/approval-electron.json', import.meta.url), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
} finally {
  await Promise.allSettled([operator?.close(), reader?.close(), application?.close(), bridge.close()]);
}
