import { afterEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRuntime, type ApprovalMode, type Cursor, type OperationData, type Response, type RuntimeClient } from '@agent-ui-runtime/core';
import { createRuntimeMcpServer, type AsyncRuntimeClient } from '../src/index.js';

const base = { protocolVersion: '0.1' as const, instanceId: 'mcp-runtime', requestId: 'request-1' };
const closing: (() => Promise<void>)[] = [];
afterEach(async () => { await Promise.all(closing.splice(0).map(close => close())); });

async function connect(client: AsyncRuntimeClient) {
  const server = createRuntimeMcpServer({ client, instanceId: base.instanceId });
  const agent = new Client({ name: 'protocol-test-agent', version: '1.0.0' });
  const [agentTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await agent.connect(agentTransport);
  closing.push(() => agent.close(), () => server.close());
  return agent;
}

function fixture(approvalMode: ApprovalMode = 'ask-user') {
  let approve!: (decision: boolean) => void;
  const runtime = createRuntime({
    instanceId: base.instanceId, app: { id: 'mcp-test', name: 'MCP fixture' },
    approvalMode,
    policy: () => ({ root: { fields: ['count'], actions: ['increment'] } }),
    confirm: () => new Promise(resolve => { approve = resolve; }),
  });
  let count = 0;
  const handler = vi.fn(() => { count++; node.update({ state: { count } }); return { count }; });
  const node = runtime.registerNode({
    id: 'root', role: 'counter', description: 'A local test counter.', state: { count },
    actions: [{
      id: 'increment', description: 'Increment the test counter once after approval.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      resultSchema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'], additionalProperties: false },
      sideEffect: true, requiresApproval: true, handler,
    }],
  });
  const client = runtime.connect({ id: 'session', subject: 'operator', expiresAt: Date.now() + 60_000 });
  return { runtime, node, client, handler, approve: (decision: boolean) => approve(decision) };
}

function structured<T>(result: Awaited<ReturnType<Client['callTool']>>): T {
  expect(result.structuredContent).toBeDefined();
  const content = result.content as { type: string; text?: string }[];
  expect(JSON.parse(content[0]!.text!)).toEqual(result.structuredContent);
  return result.structuredContent as T;
}

describe('official MCP SDK runtime adapter', () => {
  it('advertises exactly five compact schemas and supplies the initial instance binding', async () => {
    const f = fixture();
    const agent = await connect(f.client);
    expect(agent.getInstructions()).toContain('"mcp-runtime"');
    expect(agent.getInstructions()).toContain('"0.1"');
    expect(agent.getInstructions()).toContain('Approval mode');
    const { tools } = await agent.listTools();
    expect(tools.map(tool => tool.name)).toEqual(['describe', 'query', 'execute', 'getOperation', 'changes']);
    expect(JSON.stringify(tools).length).toBeLessThan(15_000);
    for (const tool of tools) {
      const validate = new Ajv({ strict: true }).compile(tool.inputSchema);
      if (tool.name === 'describe') {
        expect(validate(base)).toBe(true);
        expect(validate({ ...base, offset: 1 })).toBe(false);
      }
      if (tool.name === 'execute') {
        const input = { ...base, nodeId: 'root', nodeInstanceId: f.node.instanceId, actionId: 'increment', params: {} };
        expect(validate(input)).toBe(true);
        expect(validate({ ...input, confirmed: true })).toBe(false);
        expect(tool.annotations?.readOnlyHint).toBe(false);
      } else expect(tool.annotations?.readOnlyHint).toBe(true);
    }
  });

  it('runs discovery, snapshot, trusted approval, operation polling and changes over MCP', async () => {
    const f = fixture();
    const agent = await connect(f.client);
    const discovery = structured<Response<{ nodes: { id: string; instanceId: string; actions: { id: string }[] }[] }>>(
      await agent.callTool({ name: 'describe', arguments: base }),
    );
    if (!discovery.ok) throw new Error('Expected discovery.');
    const target = discovery.data.nodes[0]!;
    expect(target.actions.map(action => action.id)).toEqual(['increment']);
    const before = structured<Response<{ cursor: Cursor; nodes: { state: { count: number } }[] }>>(
      await agent.callTool({ name: 'query', arguments: { ...base, nodeId: target.id } }),
    );
    if (!before.ok) throw new Error('Expected snapshot.');
    expect(before.data.nodes[0]!.state.count).toBe(0);
    const input = {
      ...base, nodeId: target.id, nodeInstanceId: target.instanceId, actionId: 'increment', params: {},
      expectedRevision: before.revision, idempotencyKey: 'increment-once',
    };
    const started = structured<Response<OperationData>>(await agent.callTool({ name: 'execute', arguments: input }));
    if (!started.ok) throw new Error('Expected operation.');
    expect(started.data.operation.status).toBe('pending_approval');
    expect(f.handler).not.toHaveBeenCalled();
    const pending = structured<Response<OperationData>>(await agent.callTool({
      name: 'getOperation', arguments: { ...base, operationId: started.data.operation.id },
    }));
    expect(pending).toMatchObject({ ok: true, data: { operation: { status: 'pending_approval' } } });
    f.approve(true);
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    const finished = structured<Response<OperationData>>(await agent.callTool({
      name: 'getOperation', arguments: { ...base, operationId: started.data.operation.id },
    }));
    expect(finished).toMatchObject({ ok: true, data: { operation: { status: 'succeeded', result: { count: 1 } } } });
    const replay = structured<Response<OperationData>>(await agent.callTool({ name: 'execute', arguments: { ...input, requestId: 'replay' } }));
    expect(replay).toMatchObject({ ok: true, data: { operation: { id: started.data.operation.id } } });
    expect(f.handler).toHaveBeenCalledTimes(1);
    const changes = structured<Response<{ batches: { events: unknown[] }[] }>>(await agent.callTool({
      name: 'changes', arguments: { ...base, cursor: before.data.cursor },
    }));
    expect(changes).toMatchObject({ ok: true, data: { batches: [{ events: [{ type: 'updated', node: { state: { count: 1 } } }] }] } });
  });

  it('rejects unknown tools, forged claims, stale bindings and oversized input before forwarding', async () => {
    const f = fixture();
    const execute = vi.fn(f.client.execute);
    const agent = await connect({ ...f.client, execute });
    const input = { ...base, nodeId: 'root', nodeInstanceId: f.node.instanceId, actionId: 'increment', params: {} };
    for (const extra of [{ confirmed: true }, { approvalMode: 'full-access' }, { session: { id: 'admin' } }, { params: { value: 'x'.repeat(70_000) } }]) {
      const response = await agent.callTool({ name: 'execute', arguments: { ...input, ...extra } });
      expect(response.isError).toBe(true);
      expect(structured(response)).toMatchObject({ error: { code: 'INVALID_REQUEST' } });
    }
    expect(structured(await agent.callTool({ name: 'execute', arguments: { ...input, instanceId: 'another-app' } })))
      .toMatchObject({ error: { code: 'STALE_INSTANCE' } });
    expect(structured(await agent.callTool({ name: 'approve', arguments: {} }))).toMatchObject({ error: { code: 'UNKNOWN_TOOL' } });
    expect(execute).not.toHaveBeenCalled();
    expect(f.handler).not.toHaveBeenCalled();
  });

  it('executes an authorized full-access action once over MCP without asking the user', async () => {
    const f = fixture('full-access');
    const agent = await connect(f.client);
    const found = structured<Response<{ nodes: { actions: { requiresApproval: boolean }[] }[] }>>(
      await agent.callTool({ name: 'describe', arguments: base }),
    );
    expect(found).toMatchObject({ ok: true, data: { nodes: [{ actions: [{ requiresApproval: false }] }] } });
    const input = { ...base, nodeId: 'root', nodeInstanceId: f.node.instanceId, actionId: 'increment', params: {},
      expectedRevision: f.runtime.revision, idempotencyKey: 'full-once' };
    const started = structured<Response<OperationData>>(await agent.callTool({ name: 'execute', arguments: input }));
    if (!started.ok) throw new Error('Expected operation.');
    expect(started.data.operation.status).toBe('running');
    const finished = structured<Response<OperationData>>(await agent.callTool({ name: 'getOperation',
      arguments: { ...base, operationId: started.data.operation.id } }));
    expect(finished).toMatchObject({ ok: true, data: { operation: { status: 'succeeded', result: { count: 1 } } } });
    const replay = structured<Response<OperationData>>(await agent.callTool({ name: 'execute',
      arguments: { ...input, requestId: 'full-replay' } }));
    expect(replay).toMatchObject({ ok: true, data: { operation: { id: started.data.operation.id, status: 'succeeded' } } });
    expect(f.handler).toHaveBeenCalledTimes(1);
  });

  it('preserves runtime errors and contains invalid or leaking application responses', async () => {
    const f = fixture();
    const agent = await connect(f.client);
    const denied = await agent.callTool({ name: 'query', arguments: { ...base, nodeId: 'hidden' } });
    expect(denied.isError).toBe(true);
    expect(structured(denied)).toMatchObject({ ok: false, error: { code: 'FORBIDDEN' } });
    const malformed = await connect({
      ...f.client,
      query: (() => ({ ...base, revision: 1, ok: true, data: { secret: 'private-token' } })) as unknown as RuntimeClient['query'],
    });
    const invalid = await malformed.callTool({ name: 'query', arguments: base });
    expect(invalid.isError).toBe(true);
    expect(structured(invalid)).toMatchObject({ error: { code: 'INVALID_RESPONSE' } });
    expect(JSON.stringify(invalid)).not.toContain('private-token');
    const tooLarge = await connect({
      ...f.client,
      query: () => ({
        ...base, revision: 1, ok: true, data: {
          nodes: [{ id: 'root', instanceId: f.node.instanceId, state: { count: 'x'.repeat(70_000) } }],
          cursor: { instanceId: base.instanceId, revision: 1, scopeVersion: 1 }, truncated: false,
        },
      }),
    });
    const bounded = await tooLarge.callTool({ name: 'query', arguments: base });
    expect(structured(bounded)).toMatchObject({ error: { code: 'RESPONSE_TOO_LARGE' } });
    expect(JSON.stringify(bounded).length).toBeLessThan(1000);
  });

  it('reports a lost execution reply as uncertain and never retries or invents an operation', async () => {
    const f = fixture();
    const execute = vi.fn(async () => { throw new Error('token=private network failure'); });
    const query = vi.fn(async () => { throw new Error('token=private network failure'); });
    const agent = await connect({ ...f.client, execute, query });
    const response = await agent.callTool({ name: 'execute', arguments: {
      ...base, nodeId: 'root', nodeInstanceId: f.node.instanceId, actionId: 'increment', params: {},
      expectedRevision: f.runtime.revision, idempotencyKey: 'recover-this-key',
    } });
    expect(response.isError).toBe(true);
    expect(structured(response)).toMatchObject({ transportStatus: 'unknown', error: { code: 'TRANSPORT_UNCERTAIN' } });
    expect(JSON.stringify(response)).not.toContain('private network');
    expect(JSON.stringify(response)).not.toContain('operationId');
    expect(execute).toHaveBeenCalledTimes(1);
    const unavailable = structured(await agent.callTool({ name: 'query', arguments: base }));
    expect(unavailable).toMatchObject({ error: { code: 'TRANSPORT_UNAVAILABLE' } });
    expect(unavailable).not.toHaveProperty('transportStatus');
    expect(query).toHaveBeenCalledTimes(1);
  });
});
