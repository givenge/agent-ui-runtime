import { Ajv } from 'ajv';
import { describe, expect, it } from 'vitest';
import examples from './fixtures/protocol-examples.json' with { type: 'json' };
import protocolSchema from '../src/protocol.schema.json' with { type: 'json' };
import type { ActionDefinition, RequestMethod, Response, OperationData } from '../src/types.js';
import { createRuntime, OperationUncertain } from '../src/runtime.js';
import { assertJson, canonicalJson, cloneJson, compileSchema, jsonBytes, validateRequest } from '../src/validation.js';

describe('JSON trust boundary', () => {
  it('rejects values that JSON serialization would drop, alter, or execute', () => {
    let getterCalls = 0;
    const accessor = { get secret() { getterCalls++; return 'secret'; } };
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const hidden = Object.defineProperty({}, 'hidden', { value: 'secret' });
    const extraArrayKey = Object.assign([1], { secret: 'secret' });
    const values = [undefined, NaN, Infinity, 1n, () => 1, new Date(), new Array(1), accessor, cycle, hidden, extraArrayKey, { [Symbol('hidden')]: 1 }];
    for (const value of values) expect(() => assertJson(value)).toThrow(TypeError);
    expect(getterCalls).toBe(0);
  });

  it('copies JSON and measures UTF-8 bytes without mutating or losing prototype-named fields', () => {
    const value = JSON.parse('{"__proto__":{"secret":1},"constructor":"data","中文":"😀"}') as Record<string, unknown>;
    const copy = cloneJson(value);
    expect(copy).toEqual(value);
    expect(copy).not.toBe(value);
    expect(Object.hasOwn(copy, '__proto__')).toBe(true);
    expect(canonicalJson(value)).toBe(canonicalJson({ '中文': '😀', constructor: 'data', ...JSON.parse('{"__proto__":{"secret":1}}') }));
    expect(canonicalJson({ b: { d: 2, c: 1 }, a: 0 })).toBe(canonicalJson({ a: 0, b: { c: 1, d: 2 } }));
    expect(jsonBytes('中文')).toBe(8);
    expect(jsonBytes('😀')).toBe(6);
    expect(jsonBytes('\ud800')).toBe(8);
    expect(() => assertJson('中文', 8)).not.toThrow();
    expect(() => assertJson('中文', 7)).toThrow();
  });

  it('rejects excessively nested data before recursion can exhaust the stack', () => {
    let nested: unknown = null;
    for (let i = 0; i < 102; i++) nested = [nested];
    expect(() => assertJson(nested)).toThrow('JSON nesting exceeds 100 levels.');
  });
});

describe('protocol validation', () => {
  const base = { protocolVersion: '0.1', requestId: 'request-1', instanceId: 'runtime-1' } as const;
  const execute = { ...base, nodeId: 'node-1', nodeInstanceId: 'node-instance-1', actionId: 'delete', params: { id: 'device-1' } };

  it('rejects identity and approval claims in otherwise valid requests', () => {
    expect(validateRequest('execute', execute)).toBe(true);
    for (const claim of [{ confirmed: true }, { approvalMode: 'full-access' }, { session: { id: 'admin' } }, { subject: 'admin' }, { permissions: ['delete'] }]) {
      expect(validateRequest('execute', { ...execute, ...claim })).toBe(false);
    }
    expect(validateRequest('execute', { ...execute, params: undefined })).toBe(false);
    expect(validateRequest('describe', { ...base, requestId: '' })).toBe(false);
    expect(validateRequest('query', { ...base, offset: Number.MAX_SAFE_INTEGER + 1 })).toBe(false);
  });

  it('rejects ambiguous list requests and malformed cursors', () => {
    const request = { ...base, nodeId: 'node-1', list: { field: 'devices', offset: 0, limit: 2 } };
    expect(validateRequest('query', request)).toBe(true);
    expect(validateRequest('query', { ...base, list: request.list })).toBe(false);
    for (const mixed of [{ fields: ['devices'] }, { offset: 0 }, { limit: 2 }]) {
      expect(validateRequest('query', { ...request, ...mixed })).toBe(false);
    }
    expect(validateRequest('changes', { ...base, cursor: { instanceId: 'runtime-1', revision: 1, scopeVersion: 'admin' } })).toBe(false);
  });

  it('requires a snapshot cursor when continuing node or list pagination', () => {
    const cursor = { instanceId: base.instanceId, revision: 1, scopeVersion: 1 };
    for (const method of ['describe', 'query'] as const) {
      expect(validateRequest(method, { ...base, offset: 0 })).toBe(true);
      expect(validateRequest(method, { ...base, offset: 1 })).toBe(false);
      expect(validateRequest(method, { ...base, offset: 1, cursor })).toBe(true);
    }
    const request = { ...base, nodeId: 'node-1', list: { field: 'devices', offset: 1 } };
    expect(validateRequest('query', request)).toBe(false);
    expect(validateRequest('query', { ...request, cursor })).toBe(true);
  });

  it('validates the complete JSON workflow and its response shapes', () => {
    const ajv = new Ajv({ strict: true, ownProperties: true });
    ajv.addSchema(protocolSchema);
    const validateResponse = ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/response` });
    const validateConfirmation = ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/confirmationRequest` });
    for (const example of examples) {
      if (example.source === 'trusted-host') {
        expect(validateConfirmation(example.confirmation), example.name).toBe(true);
      } else {
        expect(validateRequest(example.method as RequestMethod, example.request), example.name).toBe(!example.invalidRequest);
        expect(validateResponse(example.response), `${example.name}: ${JSON.stringify(validateResponse.errors)}`).toBe(true);
      }
    }
  });

  it('keeps action validation synchronous, strict, and non-mutating', () => {
    const validator = compileSchema({ type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false });
    expect(validator({ id: 'device-1' })).toBe(true);
    const extra = { id: 1, secret: 'private' };
    expect(validator(extra)).toBe(false);
    expect(extra).toEqual({ id: 1, secret: 'private' });
    expect(() => compileSchema({ type: 'object', unknownKeyword: true })).toThrow();
    expect(() => compileSchema({ $async: true, type: 'object' })).toThrow('Asynchronous schemas are not supported.');
  });

  it('projects only declared app/action metadata and accepts maximum-length runtime IDs', () => {
    const app = { id: 'app', name: 'Example', privateToken: 'private-app-token' };
    const action = { id: 'read', description: 'Read', inputSchema: true, resultSchema: true, sideEffect: false, handler: () => null, privateToken: 'private-action-token' };
    const runtime = createRuntime({
      instanceId: 'a'.repeat(256), app, now: () => 1000,
      policy: () => ({ root: { fields: [], actions: ['read'] } }),
    });
    const node = runtime.registerNode({ id: 'root', role: 'page', description: 'Root', state: {}, actions: [action] });
    const client = runtime.connect({ id: 'session', subject: 'reader', expiresAt: 2000 });
    const request = { ...base, instanceId: runtime.instanceId };
    const snapshot = client.query(request);
    if (!snapshot.ok) throw new Error('Expected snapshot.');
    const description = client.describe(request);
    node.update({ description: 'Updated' });
    const changes = client.changes({ ...request, cursor: snapshot.data.cursor });
    const ajv = new Ajv({ strict: true, ownProperties: true });
    ajv.addSchema(protocolSchema);
    const validateResponse = ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/response` });
    for (const response of [snapshot, description, changes]) expect(validateResponse(response), JSON.stringify(validateResponse.errors)).toBe(true);
    expect(JSON.stringify([snapshot, description, changes])).not.toContain('private');
    expect(description.ok && description.data.app).toEqual({ id: 'app', name: 'Example' });
    expect(node.instanceId.length).toBeLessThanOrEqual(256);
    expect(() => createRuntime({ instanceId: 'invalid-app', app: { id: 'app', name: 'Example', description: 123 as never } })).toThrow(TypeError);
  });

  it('validates actual runtime pagination, changes, errors, and all operation states', async () => {
    const ajv = new Ajv({ strict: true, ownProperties: true });
    ajv.addSchema(protocolSchema);
    const validateResponse = ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/response` });
    const checked = <T>(response: T): T => {
      expect(validateResponse(response), JSON.stringify(validateResponse.errors)).toBe(true);
      return response;
    };
    let approve: (value: boolean) => void = () => { throw new Error('Approval has not been requested.'); };
    const actions: ActionDefinition[] = [
      { id: 'ok', description: 'Return a public result.', inputSchema: { type: 'null' }, resultSchema: { type: 'string' }, sideEffect: false, handler: () => 'done' },
      { id: 'fail', description: 'Simulate a business failure.', inputSchema: { type: 'null' }, resultSchema: { type: 'null' }, sideEffect: false, handler: () => { throw new Error('private'); } },
      { id: 'unknown', description: 'Simulate an uncertain result.', inputSchema: { type: 'null' }, resultSchema: { type: 'null' }, sideEffect: false, handler: () => { throw new OperationUncertain('private'); } },
      { id: 'approve', description: 'Require trusted approval.', inputSchema: { type: 'null' }, resultSchema: { type: 'null' }, sideEffect: true, requiresApproval: true, handler: () => null },
    ];
    const runtime = createRuntime({
      instanceId: 'runtime-1', app: { id: 'app', name: 'Example' }, now: () => 1000,
      limits: { maxPageSize: 1 },
      policy: () => ({ root: { fields: ['rows'], actions: actions.map(action => action.id) }, child: { fields: ['count'], actions: [] } }),
      confirm: () => new Promise(resolve => { approve = resolve; }),
    });
    const root = runtime.registerNode({ id: 'root', role: 'page', description: 'Root', state: { rows: [1, 2, 3] }, actions });
    const client = runtime.connect({ id: 'session', subject: 'reader', expiresAt: 2000 });
    const initial = checked(client.query(base));
    if (!initial.ok) throw new Error('Expected snapshot.');
    const child = runtime.registerNode({ id: 'child', parentId: 'root', role: 'region', description: 'Child', state: { count: 1 } });
    const description = checked(client.describe(base));
    if (!description.ok) throw new Error('Expected description.');
    expect(description.data.truncated).toBe(true);
    checked(client.describe({ ...base, offset: description.data.nextOffset!, cursor: description.data.cursor }));
    const query = checked(client.query(base));
    if (!query.ok) throw new Error('Expected query.');
    checked(client.query({ ...base, offset: query.data.nextOffset!, cursor: query.data.cursor }));
    const list = checked(client.query({ ...base, nodeId: 'root', list: { field: 'rows', limit: 1 } }));
    if (!list.ok) throw new Error('Expected list.');
    checked(client.query({ ...base, nodeId: 'root', cursor: list.data.cursor, list: { field: 'rows', offset: list.data.page!.nextOffset!, limit: 1 } }));
    root.update({ state: { rows: [2, 3] } });
    child.unregister();
    let changesCursor = initial.data.cursor;
    for (const expectedType of ['added', 'updated', 'removed']) {
      const change = checked(client.changes({ ...base, cursor: changesCursor, limit: 1 }));
      if (!change.ok) throw new Error('Expected changes.');
      expect(change.data.batches[0]!.events[0]!.type).toBe(expectedType);
      changesCursor = change.data.cursor;
    }
    checked(client.changes({ ...base, cursor: changesCursor }));
    checked(client.query({ ...base, nodeId: 'private' }));
    checked(client.describe(null as never));
    const results: Response<OperationData>[] = [];
    for (const actionId of ['ok', 'fail', 'unknown', 'approve']) {
      results.push(checked(client.execute({
        ...base, nodeId: 'root', nodeInstanceId: root.instanceId, actionId, params: null,
        ...(actionId === 'approve' ? { expectedRevision: runtime.revision, idempotencyKey: 'approval-1' } : {}),
      })));
    }
    for (const result of results) {
      if (!result.ok) throw new Error('Expected operation.');
      expect(result.data.operation.status).toBe(result.data.operation.actionId === 'approve' ? 'pending_approval' : 'running');
    }
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    approve(true);
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
    const expectedStatuses = ['succeeded', 'failed', 'unknown', 'succeeded'];
    for (const [index, result] of results.entries()) {
      if (!result.ok) throw new Error('Expected operation.');
      const final = checked(client.getOperation({ ...base, operationId: result.data.operation.id }));
      if (!final.ok) throw new Error('Expected operation result.');
      expect(final.data.operation.status).toBe(expectedStatuses[index]);
    }
  });
});
