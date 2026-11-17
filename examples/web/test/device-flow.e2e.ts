import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ChangesData, DescribeData, Operation, OperationData, QueryData, Response } from '@agent-ui-runtime/core';
import { startDemoBridge } from '../server.js';
import fixture from '../../fixtures/devices.json' with { type: 'json' };

test('real browser and separate MCP process complete discovery, query, confirmation and reconnect', async ({ page }) => {
  const bridge = await startDemoBridge(0);
  const credentials = JSON.parse(await readFile(bridge.appFile, 'utf8')) as { url: string; token: string };
  let agent: Client | undefined;
  let serial = 0;
  async function connectPage() {
    await page.getByText('Agent 连接', { exact: false }).first().click();
    await page.getByLabel('桥接地址').fill(credentials.url);
    await page.getByLabel('应用凭据').fill(credentials.token);
    await page.getByRole('button', { name: '连接应用' }).click();
    await expect(page.getByText(/应用已连接/)).toBeVisible();
    await expect(page.getByLabel('应用凭据')).toHaveValue('');
  }
  async function connectMcp() {
    agent = new Client({ name: 'browser-acceptance', version: '1.0.0' });
    await agent.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'examples/web/mcp.ts', bridge.operatorFile],
      cwd: fileURLToPath(new URL('../../../', import.meta.url)), stderr: 'pipe',
    }));
    const instanceId = agent.getInstructions()!.match(/instanceId "([^"]+)"/)![1]!;
    return instanceId;
  }
  let instanceId = '';
  function request(fields: Record<string, unknown> = {}) { return { protocolVersion: '0.1', requestId: `e2e-${++serial}`, instanceId, ...fields }; }
  async function raw<T>(method: string, fields: Record<string, unknown> = {}) {
    return (await agent!.callTool({ name: method, arguments: request(fields) })).structuredContent as Response<T>;
  }
  async function call<T>(method: string, fields: Record<string, unknown> = {}) {
    const response = await raw<T>(method, fields);
    expect(response.ok, JSON.stringify(response)).toBe(true);
    if (!response.ok) throw new Error(response.error.code);
    return response;
  }
  async function finish(operationId: string) {
    let operation: Operation | undefined;
    await expect.poll(async () => {
      operation = (await call<OperationData>('getOperation', { operationId })).data.operation;
      return operation.status;
    }).not.toMatch(/^(running|pending_approval)$/);
    return operation!;
  }
  try {
    await page.goto('/');
    await expect(page.getByRole('row')).toHaveCount(8);
    await connectPage();
    instanceId = await connectMcp();
    expect((await agent!.listTools()).tools.map(tool => tool.name)).toEqual(['describe', 'query', 'execute', 'getOperation', 'changes']);
    const discovered = await call<DescribeData>('describe');
    const node = discovered.data.nodes[0]!;
    const target = { nodeId: node.id, nodeInstanceId: node.instanceId };
    await call<QueryData>('query', { nodeId: node.id });
    const search = await call<OperationData>('execute', { ...target, actionId: 'search', params: { nameContains: 'WJ', status: 'offline', offlineHoursGreaterThan: 24 } });
    expect((await finish(search.data.operation.id)).result).toEqual(fixture.devices.slice(0, 2));
    await expect(page.getByRole('row')).toHaveCount(3);
    for (const device of fixture.devices.slice(0, 2)) {
      const detail = await call<OperationData>('execute', { ...target, actionId: 'detail', params: { id: device.id } });
      expect((await finish(detail.data.operation.id)).result).toEqual(device);
    }
    const beforeHuman = await call<QueryData>('query');
    await page.getByLabel('名称包含').fill('AB');
    await page.getByRole('button', { name: '查询设备' }).click();
    await expect(page.getByText('AB-Gateway', { exact: true })).toBeVisible();
    const changed = await call<ChangesData>('changes', { cursor: beforeHuman.data.cursor });
    expect(JSON.stringify(changed.data)).toContain('AB');
    const humanState = await call<QueryData>('query');
    expect(humanState.data.nodes[0]!.state.filters).toMatchObject({ nameContains: 'AB' });

    const deletion = { ...target, actionId: 'delete', params: { id: 'dev-wj-001' }, expectedRevision: humanState.revision, idempotencyKey: 'denied-delete' };
    const pending = await call<OperationData>('execute', deletion);
    expect(pending.data.operation.status).toBe('pending_approval');
    await expect(page.getByRole('dialog')).toBeVisible();
    await expect(page.getByRole('button', { name: '拒绝删除' })).toBeFocused();
    await page.getByRole('button', { name: '拒绝删除' }).click();
    expect(await finish(pending.data.operation.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_DENIED' } });
    expect((await call<QueryData>('query')).data.nodes[0]!.state.total).toBe(7);

    const approvedInput = { ...deletion, idempotencyKey: 'approved-delete' };
    const approved = await call<OperationData>('execute', approvedInput);
    await page.getByRole('button', { name: '批准删除' }).click();
    expect(await finish(approved.data.operation.id)).toMatchObject({ status: 'succeeded', result: { deletedId: 'dev-wj-001' } });
    expect((await call<OperationData>('execute', approvedInput)).data.operation.id).toBe(approved.data.operation.id);
    await expect.poll(async () => (await call<QueryData>('query')).data.nodes[0]!.state.total).toBe(6);
    const all = await call<OperationData>('execute', { ...target, actionId: 'search', params: { nameContains: '', status: 'all', offlineHoursGreaterThan: 0 } });
    expect((await finish(all.data.operation.id)).result).toEqual(fixture.devices.filter(device => device.id !== 'dev-wj-001').sort((a, b) => a.id.localeCompare(b.id)));
    await expect(page.getByRole('row')).toHaveCount(7);

    const beforeDisconnect = await call<QueryData>('query');
    const disconnected = await call<OperationData>('execute', { ...deletion, params: { id: 'dev-wj-002' }, expectedRevision: beforeDisconnect.revision, idempotencyKey: 'disconnect-delete' });
    await expect(page.getByRole('dialog')).toBeVisible();
    await agent!.close();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    instanceId = await connectMcp();
    expect(await finish(disconnected.data.operation.id)).toMatchObject({ status: 'failed', error: { code: 'APPROVAL_DENIED' } });
    expect((await call<QueryData>('query')).data.nodes[0]!.state.total).toBe(6);
    await page.reload();
    await agent!.close();
    await connectPage();
    instanceId = await connectMcp();
    expect(instanceId).not.toBe(beforeDisconnect.instanceId);
    expect(await raw('changes', { cursor: beforeDisconnect.data.cursor })).toMatchObject({ ok: false, error: { code: 'RESYNC_REQUIRED' } });
    await page.screenshot({ path: 'examples/web/test-results/device-manager.png', fullPage: true });
  } finally { await agent?.close(); await bridge.close(); }
});
