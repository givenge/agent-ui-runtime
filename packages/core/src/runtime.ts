import type { ValidateFunction } from 'ajv';
import { assertJson, canonicalJson, cloneJson, compileSchema, jsonBytes, validateRequest } from './validation.js';
import {
  PROTOCOL_VERSION,
  type ActionDefinition, type AuditEvent, type BaseRequest, type ChangeBatch, type ChangeEvent,
  type ChangesData, type ChangesRequest, type Cursor, type DescribeData, type DescribeRequest,
  type ErrorCode, type ExecuteRequest, type Grants, type JsonObject, type JsonValue, type NodeDefinition,
  type NodeDescription, type NodeGrant, type NodeHandle, type NodePatch, type NodeState, type Operation,
  type OperationData, type PublicAction, type PublicNode, type QueryData, type QueryRequest,
  type RequestMethod, type Response, type Runtime, type RuntimeClient, type RuntimeError,
  type RuntimeLimits, type RuntimeOptions, type Session,
} from './types.js';

const messages: Record<ErrorCode, string> = {
  INVALID_REQUEST: 'The request does not match the protocol.',
  UNAUTHENTICATED: 'The session is missing or expired.',
  FORBIDDEN: 'The session does not have the required permission.',
  NOT_FOUND: 'The requested resource does not exist.',
  STALE_INSTANCE: 'The target instance has changed. Discover it again.',
  CONFLICT: 'The observed state or action changed. Read it again.',
  RESYNC_REQUIRED: 'The cursor is no longer valid. Read a new snapshot.',
  UNAVAILABLE: 'The target or action is currently unavailable.',
  INVALID_PARAMS: 'The parameters do not match the action schema.',
  INVALID_RESULT: 'The handler did not return a valid public result.',
  APPROVAL_REQUIRED: 'A trusted approval provider is required.',
  APPROVAL_DENIED: 'The user did not approve this operation.',
  APPROVAL_EXPIRED: 'The approval expired before execution.',
  IDEMPOTENCY_CONFLICT: 'The idempotency key was used for a different request.',
  RATE_LIMITED: 'The request rate limit was reached. Try again later.',
  RESOURCE_LIMIT: 'The runtime resource limit was reached. Try again later.',
  RESPONSE_TOO_LARGE: 'The response exceeds the byte limit. Request a smaller projection.',
  BUSINESS_FAILED: 'The business handler failed. Verify business state before retrying.',
  UNKNOWN_RESULT: 'The business outcome is uncertain. Reconcile it before retrying.',
  INTERNAL_ERROR: 'The runtime could not process this request.',
};

const defaults: RuntimeLimits = {
  maxNodes: 1000, maxPageSize: 100, maxRequestBytes: 64 * 1024, maxResponseBytes: 64 * 1024,
  maxStateBytes: 256 * 1024, maxHistoryBatches: 100, maxHistoryBytes: 1024 * 1024,
  maxOperations: 1000, maxPendingOperations: 100, operationTtlMs: 5 * 60 * 1000,
  approvalTtlMs: 60 * 1000, maxRequestsPerMinute: 1000,
};

class Fault extends Error {
  constructor(readonly code: ErrorCode) { super(messages[code]); }
}
export class OperationUncertain extends Error {}
function fail(code: ErrorCode): never { throw new Fault(code); }
function error(code: ErrorCode): RuntimeError { return { code, message: messages[code] }; }
function identifier(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.length || [...value].length > 256) throw new TypeError('Invalid identifier.');
}
function terminal(operation: Operation): boolean {
  return operation.status !== 'running' && operation.status !== 'pending_approval';
}

interface StoredAction { public: PublicAction; handler: ActionDefinition['handler']; input: ValidateFunction; output: ValidateFunction }
interface StoredNode { public: PublicNode; actions: Map<string, StoredAction> }
interface Connection { session: Session; key: string; fingerprint?: string; scopeVersion: number }
interface RecordOperation {
  operation: Operation;
  request: ExecuteRequest;
  connection: Connection;
  action: StoredAction;
  fingerprint: string;
  key?: string;
  approvalExpiresAt?: number;
}

export function createRuntime(options: RuntimeOptions): Runtime {
  identifier(options.instanceId);
  identifier(options.app.id);
  if (typeof options.app.name !== 'string' || !options.app.name.length) throw new TypeError('An app name is required.');
  if (options.app.description !== undefined && typeof options.app.description !== 'string') throw new TypeError('Invalid app description.');
  const instanceId = options.instanceId;
  const app = cloneJson({
    id: options.app.id, name: options.app.name,
    ...(options.app.description === undefined ? {} : { description: options.app.description }),
  });
  const limits = { ...defaults, ...options.limits };
  for (const [key, value] of Object.entries(limits)) {
    if (!Object.hasOwn(defaults, key) || !Number.isSafeInteger(value) || value <= 0) throw new TypeError('Limits must be positive safe integers.');
  }
  const now = options.now ?? Date.now;
  const policy = options.policy;
  const approvalMode = options.approvalMode === undefined ? 'ask-user' : options.approvalMode;
  if (approvalMode !== 'ask-user' && approvalMode !== 'full-access') throw new TypeError('Invalid approval mode.');
  const confirm = options.confirm;
  const audit = options.audit;
  const nodes = new Map<string, StoredNode>();
  const operations = new Map<string, RecordOperation>();
  const idempotency = new Map<string, RecordOperation>();
  const listeners = new Set<(revision: number) => void>();
  const history: { batch: ChangeBatch; bytes: number }[] = [];
  let historyBytes = 0;
  let revision = 0;
  let sequence = 0;
  let scopeSequence = 0;
  let windowStart = now();
  let requests = 0;
  let writes = Promise.resolve();

  function envelope(requestId: string) {
    return { protocolVersion: PROTOCOL_VERSION, requestId, instanceId, revision };
  }
  // Error responses must also fit, even when an identifier requires JSON escaping.
  if (Math.max(...Object.keys(messages).map(code => jsonBytes({
    ...envelope('\0'.repeat(256)), revision: Number.MAX_SAFE_INTEGER, ok: false, error: error(code as ErrorCode),
  }))) > limits.maxResponseBytes) throw new TypeError('maxResponseBytes cannot hold a protocol error response.');

  function emitAudit(event: AuditEvent): void {
    try { audit?.(cloneJson(event)); } catch { /* Host logging cannot change an operation outcome. */ }
  }
  function publish(events: ChangeEvent[]): void {
    revision++;
    const batch = cloneJson({ revision, events });
    const bytes = jsonBytes(batch);
    history.push({ batch, bytes });
    historyBytes += bytes;
    while (history.length > limits.maxHistoryBatches || historyBytes > limits.maxHistoryBytes) {
      historyBytes -= history.shift()!.bytes;
    }
    for (const listener of [...listeners]) {
      try { listener(revision); } catch { /* Observers cannot roll back an already published state. */ }
    }
  }
  function prepareActions(definitions: ActionDefinition[]): Map<string, StoredAction> {
    if (!Array.isArray(definitions)) throw new TypeError('Actions must be an array.');
    const actions = new Map<string, StoredAction>();
    for (const definition of definitions) {
      identifier(definition.id);
      if (actions.has(definition.id)) throw new TypeError('Duplicate action ID.');
      if (typeof definition.handler !== 'function' || typeof definition.description !== 'string'
        || typeof definition.sideEffect !== 'boolean') throw new TypeError('Invalid action.');
      for (const key of ['requiresApproval', 'requiresRevision', 'available'] as const) {
        if (definition[key] !== undefined && typeof definition[key] !== 'boolean') throw new TypeError('Invalid action flag.');
      }
      const projection: PublicAction = cloneJson({
        id: definition.id, description: definition.description, inputSchema: definition.inputSchema,
        resultSchema: definition.resultSchema, sideEffect: definition.sideEffect,
        ...(definition.requiresApproval === undefined ? {} : { requiresApproval: definition.requiresApproval }),
        ...(definition.requiresRevision === undefined ? {} : { requiresRevision: definition.requiresRevision }),
        ...(definition.available === undefined ? {} : { available: definition.available }),
      });
      actions.set(definition.id, {
        public: projection, handler: definition.handler, input: compileSchema(projection.inputSchema), output: compileSchema(projection.resultSchema),
      });
    }
    return actions;
  }
  function checkPublicNode(node: PublicNode): void {
    if (typeof node.description !== 'string' || typeof node.role !== 'string' || !node.role.length
      || typeof node.available !== 'boolean' || node.state === null || Array.isArray(node.state)
      || typeof node.state !== 'object') throw new TypeError('Invalid node projection.');
    assertJson(node, limits.maxStateBytes);
  }
  function registerNode(definition: NodeDefinition): NodeHandle {
    identifier(definition.id);
    if (nodes.has(definition.id)) throw new TypeError('Duplicate node ID.');
    if (nodes.size >= limits.maxNodes) throw new TypeError('Node limit reached.');
    if (definition.parentId !== undefined) {
      identifier(definition.parentId);
      if (definition.parentId === definition.id || !nodes.has(definition.parentId)) throw new TypeError('Invalid parent node.');
    }
    const actions = prepareActions(definition.actions ?? []);
    const node: StoredNode = {
      public: {
        id: definition.id, instanceId: `node:${++sequence}`,
        ...(definition.parentId === undefined ? {} : { parentId: definition.parentId }),
        role: definition.role, description: definition.description, available: definition.available ?? true,
        state: cloneJson(definition.state), actions: [...actions.values()].map(action => action.public),
      }, actions,
    };
    checkPublicNode(node.public);
    nodes.set(definition.id, node);
    publish([{ type: 'added', node: node.public }]);
    return {
      instanceId: node.public.instanceId,
      update(patch: NodePatch) {
        if (nodes.get(node.public.id) !== node) throw new TypeError('This node handle is stale.');
        if (Object.keys(patch).some(key => !['description', 'state', 'available', 'actions'].includes(key))) throw new TypeError('Invalid node patch.');
        const nextActions = patch.actions === undefined ? node.actions : prepareActions(patch.actions);
        const projection: PublicNode = {
          ...node.public,
          ...(patch.description === undefined ? {} : { description: patch.description }),
          ...(patch.available === undefined ? {} : { available: patch.available }),
          ...(patch.state === undefined ? {} : { state: cloneJson(patch.state) }),
          actions: [...nextActions.values()].map(action => action.public),
        };
        checkPublicNode(projection);
        node.public = projection;
        node.actions = nextActions;
        publish([{ type: 'updated', node: projection }]);
      },
      unregister() {
        if (nodes.get(node.public.id) !== node) return;
        const subtree = descendants(node.public.id);
        const events: ChangeEvent[] = [];
        for (const entry of subtree) {
          nodes.delete(entry.public.id);
          events.push({ type: 'removed', nodeId: entry.public.id, nodeInstanceId: entry.public.instanceId });
        }
        publish(events);
      },
    };
  }
  function descendants(nodeId?: string): StoredNode[] {
    if (nodeId === undefined) return [...nodes.values()];
    const selected = new Set([nodeId]);
    // Parents are registered before children; Map iteration preserves that order.
    return [...nodes.values()].filter(node => {
      if (node.public.parentId && selected.has(node.public.parentId)) selected.add(node.public.id);
      return selected.has(node.public.id);
    });
  }
  function scope(connection: Connection): Map<string, NodeGrant> {
    if (now() >= connection.session.expiresAt) fail('UNAUTHENTICATED');
    let grants: Grants = {};
    try {
      grants = cloneJson(policy?.(cloneJson(connection.session)) ?? {});
      if (grants === null || typeof grants !== 'object' || Array.isArray(grants)) throw new TypeError();
      for (const grant of Object.values(grants)) {
        if (!grant || !Array.isArray(grant.fields) || !Array.isArray(grant.actions)
          || (grant.requireApproval !== undefined && !Array.isArray(grant.requireApproval))) throw new TypeError();
        for (const list of [grant.fields, grant.actions, grant.requireApproval ?? []]) {
          if (list.some(value => typeof value !== 'string')) throw new TypeError();
          list.sort();
        }
      }
    } catch { grants = {}; }
    const fingerprint = canonicalJson(grants);
    if (connection.fingerprint !== fingerprint) {
      connection.fingerprint = fingerprint;
      connection.scopeVersion = ++scopeSequence;
    }
    const granted = new Map(Object.entries(grants).filter(([, grant]) => grant.fields.length || grant.actions.length));
    if (!granted.size) fail('FORBIDDEN');
    return granted;
  }
  function cursor(connection: Connection, at = revision): Cursor {
    return { instanceId, revision: at, scopeVersion: connection.scopeVersion };
  }
  function checkCursor(value: Cursor | undefined, connection: Connection, snapshot: boolean): void {
    if (value === undefined) return;
    if (value.instanceId !== instanceId || value.scopeVersion !== connection.scopeVersion || value.revision > revision) fail('RESYNC_REQUIRED');
    if (snapshot && value.revision !== revision) fail('CONFLICT');
  }
  function needsApproval(action: PublicAction, grant: NodeGrant): boolean {
    return approvalMode === 'ask-user' && (action.requiresApproval === true || grant.requireApproval?.includes(action.id) === true);
  }
  function visibleNode(node: PublicNode, grants: Map<string, NodeGrant>): PublicNode | undefined {
    const grant = grants.get(node.id);
    if (!grant) return;
    return {
      id: node.id, instanceId: node.instanceId,
      ...(node.parentId !== undefined && grants.has(node.parentId) ? { parentId: node.parentId } : {}),
      role: node.role, description: node.description, available: node.available,
      actions: node.actions.filter(action => grant.actions.includes(action.id)).map(action =>
        action.requiresApproval !== undefined || grant.requireApproval?.includes(action.id)
          ? { ...action, requiresApproval: needsApproval(action, grant) } : action),
      state: Object.fromEntries(Object.entries(node.state).filter(([field]) => grant.fields.includes(field))),
    };
  }
  function select(nodeId: string | undefined, grants: Map<string, NodeGrant>): PublicNode[] {
    if (nodeId !== undefined) {
      if (!grants.has(nodeId)) fail('FORBIDDEN');
      if (!nodes.has(nodeId)) fail('NOT_FOUND');
    }
    return descendants(nodeId).flatMap(node => {
      const visible = visibleNode(node.public, grants);
      return visible ? [visible] : [];
    });
  }
  function fits(requestId: string, data: unknown): boolean {
    return jsonBytes({ ...envelope(requestId), ok: true, data }) <= limits.maxResponseBytes;
  }
  function pageNodes<T, D>(items: T[], offset: number, limit: number, build: (items: T[], next?: number) => D, requestId: string): D {
    const page: T[] = [];
    for (let i = offset; i < items.length && page.length < limit; i++) {
      page.push(items[i]!);
      const next = i + 1 < items.length ? i + 1 : undefined;
      if (!fits(requestId, build(page, next))) {
        page.pop();
        if (!page.length) fail('RESPONSE_TOO_LARGE');
        break;
      }
    }
    const next = offset + page.length < items.length ? offset + page.length : undefined;
    const data = build(page, next);
    if (!fits(requestId, data)) fail('RESPONSE_TOO_LARGE');
    return data;
  }
  function describe(request: DescribeRequest, connection: Connection, grants: Map<string, NodeGrant>): DescribeData {
    checkCursor(request.cursor, connection, true);
    const descriptions: NodeDescription[] = select(request.nodeId, grants).map(({ state: _, ...node }) => node);
    return pageNodes(descriptions, request.offset ?? 0, Math.min(request.limit ?? limits.maxPageSize, limits.maxPageSize), (page, next) => ({
      app, nodes: page, cursor: cursor(connection), truncated: next !== undefined,
      ...(next === undefined ? {} : { nextOffset: next }),
    }), request.requestId);
  }
  function query(request: QueryRequest, connection: Connection, grants: Map<string, NodeGrant>): QueryData {
    checkCursor(request.cursor, connection, true);
    const selected = select(request.nodeId, grants);
    if (request.list) {
      const node = selected[0]!;
      if (!grants.get(node.id)!.fields.includes(request.list.field)) fail('FORBIDDEN');
      const list = Object.hasOwn(node.state, request.list.field) ? node.state[request.list.field] : undefined;
      if (!Array.isArray(list)) fail('INVALID_REQUEST');
      const offset = request.list.offset ?? 0;
      const field = request.list.field;
      return pageNodes(list, offset, Math.min(request.list.limit ?? limits.maxPageSize, limits.maxPageSize), (page, next) => ({
        nodes: [{ id: node.id, instanceId: node.instanceId, ...(node.parentId === undefined ? {} : { parentId: node.parentId }), state: { [field]: page } }],
        cursor: cursor(connection), truncated: next !== undefined,
        page: { field, offset, total: list.length, ...(next === undefined ? {} : { nextOffset: next }) },
      }), request.requestId);
    }
    const states: NodeState[] = selected.map(node => {
      if (request.fields?.some(field => !grants.get(node.id)!.fields.includes(field))) fail('FORBIDDEN');
      return {
        id: node.id, instanceId: node.instanceId, ...(node.parentId === undefined ? {} : { parentId: node.parentId }),
        state: request.fields === undefined ? node.state : Object.fromEntries(Object.entries(node.state).filter(([field]) => request.fields!.includes(field))),
      };
    });
    return pageNodes(states, request.offset ?? 0, Math.min(request.limit ?? limits.maxPageSize, limits.maxPageSize), (page, next) => ({
      nodes: page, cursor: cursor(connection), truncated: next !== undefined, ...(next === undefined ? {} : { nextOffset: next }),
    }), request.requestId);
  }
  function changes(request: ChangesRequest, connection: Connection, grants: Map<string, NodeGrant>): ChangesData {
    checkCursor(request.cursor, connection, false);
    if (request.cursor.revision < revision && (!history.length || request.cursor.revision < history[0]!.batch.revision - 1)) fail('RESYNC_REQUIRED');
    const batches: ChangeBatch[] = [];
    let at = request.cursor.revision;
    for (const { batch } of history) {
      if (batch.revision <= at) continue;
      if (batches.length >= Math.min(request.limit ?? limits.maxPageSize, limits.maxPageSize)) break;
      const events = batch.events.flatMap((event): ChangeEvent[] => {
        if (event.type === 'removed') return grants.has(event.nodeId) ? [event] : [];
        const node = visibleNode(event.node, grants);
        return node ? [{ type: event.type, node }] : [];
      });
      const next = { revision: batch.revision, events };
      batches.push(next);
      if (!fits(request.requestId, { batches, cursor: cursor(connection, batch.revision), truncated: batch.revision < revision })) {
        batches.pop();
        if (!batches.length) fail('RESPONSE_TOO_LARGE');
        break;
      }
      at = batch.revision;
    }
    return { batches, cursor: cursor(connection, at), truncated: at < revision };
  }
  function actionPermission(request: ExecuteRequest, grants: Map<string, NodeGrant>): NodeGrant {
    const grant = grants.get(request.nodeId);
    if (!grant?.actions.includes(request.actionId)) fail('FORBIDDEN');
    return grant;
  }
  function checkAction(request: ExecuteRequest, grants: Map<string, NodeGrant>, previous?: StoredAction): StoredAction {
    actionPermission(request, grants);
    const node = nodes.get(request.nodeId);
    if (!node || node.public.instanceId !== request.nodeInstanceId) fail('STALE_INSTANCE');
    const action = node.actions.get(request.actionId);
    if (!action) fail('NOT_FOUND');
    if (previous && previous !== action) fail('CONFLICT');
    if (!node.public.available || action.public.available === false) fail('UNAVAILABLE');
    if (action.public.sideEffect && (!request.idempotencyKey || request.expectedRevision === undefined)) fail('INVALID_REQUEST');
    if (action.public.requiresRevision && request.expectedRevision === undefined) fail('INVALID_REQUEST');
    if (request.expectedRevision !== undefined && request.expectedRevision !== revision) fail('CONFLICT');
    if (!action.input(request.params)) fail('INVALID_PARAMS');
    return action;
  }
  function finish(record: RecordOperation, status: Operation['status'], code?: ErrorCode, result?: JsonValue): void {
    if (terminal(record.operation)) return;
    record.operation = {
      ...record.operation, status, updatedAt: now(), observedRevision: revision,
      ...(code === undefined ? {} : { error: error(code) }), ...(result === undefined ? {} : { result }),
    };
    emitAudit({
      phase: code?.startsWith('APPROVAL_') ? 'approval' : 'completion',
      ...(code?.startsWith('APPROVAL_') ? { approvalMode } : {}),
      requestId: record.request.requestId, sessionId: record.connection.session.id, subject: record.connection.session.subject,
      method: 'execute', at: now(), nodeId: record.request.nodeId, nodeInstanceId: record.request.nodeInstanceId,
      actionId: record.request.actionId, operationId: record.operation.id, status,
      ...(code === undefined ? {} : { code }),
    });
  }
  function sweep(): void {
    for (const [id, record] of operations) {
      if (record.operation.status === 'pending_approval' && now() >= record.approvalExpiresAt!) finish(record, 'failed', 'APPROVAL_EXPIRED');
      if (terminal(record.operation) && now() - record.operation.updatedAt >= limits.operationTtlMs) {
        operations.delete(id);
        if (record.key && idempotency.get(record.key) === record) idempotency.delete(record.key);
      }
    }
  }
  async function run(record: RecordOperation): Promise<void> {
    if (terminal(record.operation)) return;
    try {
      const grants = scope(record.connection);
      const action = checkAction(record.request, grants, record.action);
      const grant = grants.get(record.request.nodeId)!;
      if (needsApproval(action.public, grant) && record.approvalExpiresAt === undefined) fail('CONFLICT');
      if (record.approvalExpiresAt !== undefined && now() >= record.approvalExpiresAt) fail('APPROVAL_EXPIRED');
      const { request, connection, operation } = record;
      if (approvalMode === 'full-access' && (action.public.requiresApproval || grant.requireApproval?.includes(request.actionId))) {
        emitAudit({
          phase: 'approval', approvalMode, requestId: request.requestId, sessionId: connection.session.id,
          subject: connection.session.subject, method: 'execute', at: now(), nodeId: request.nodeId,
          nodeInstanceId: request.nodeInstanceId, actionId: request.actionId, operationId: operation.id, status: 'running',
        });
      }
      const context = {
        session: cloneJson(connection.session), operationId: operation.id, nodeId: request.nodeId,
        nodeInstanceId: request.nodeInstanceId, actionId: request.actionId,
        ...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
        ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      };
      let result: JsonValue;
      try { result = await action.handler(cloneJson(request.params), context); }
      catch (cause) {
        finish(record, cause instanceof OperationUncertain ? 'unknown' : 'failed', cause instanceof OperationUncertain ? 'UNKNOWN_RESULT' : 'BUSINESS_FAILED');
        return;
      }
      try {
        assertJson(result, limits.maxResponseBytes);
        if (!action.output(result)) fail('INVALID_RESULT');
        result = cloneJson(result);
      } catch { fail('INVALID_RESULT'); }
      if (!fits(request.requestId, { operation: { ...operation, status: 'succeeded', updatedAt: now(), observedRevision: revision, result } })) fail('RESPONSE_TOO_LARGE');
      finish(record, 'succeeded', undefined, result);
    } catch (cause) { finish(record, 'failed', cause instanceof Fault ? cause.code : 'INTERNAL_ERROR'); }
  }
  function enqueue(record: RecordOperation): void {
    record.operation.status = 'running';
    record.operation.updatedAt = now();
    if (record.action.public.sideEffect) writes = writes.then(() => run(record));
    else void Promise.resolve().then(() => run(record));
  }
  async function requestApproval(record: RecordOperation): Promise<void> {
    if (terminal(record.operation)) return;
    if (!confirm) { finish(record, 'failed', 'APPROVAL_REQUIRED'); return; }
    try {
      const request = record.request;
      const approved = await confirm({
        session: cloneJson(record.connection.session), operationId: record.operation.id,
        nodeId: request.nodeId, nodeInstanceId: request.nodeInstanceId, actionId: request.actionId,
        params: cloneJson(request.params), expiresAt: record.approvalExpiresAt!,
        ...(request.expectedRevision === undefined ? {} : { expectedRevision: request.expectedRevision }),
        ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
      });
      if (terminal(record.operation)) return;
      if (now() >= record.approvalExpiresAt!) fail('APPROVAL_EXPIRED');
      if (approved !== true) fail('APPROVAL_DENIED');
      emitAudit({
        phase: 'approval', approvalMode, requestId: request.requestId, sessionId: record.connection.session.id,
        subject: record.connection.session.subject, method: 'execute', at: now(),
        nodeId: request.nodeId, nodeInstanceId: request.nodeInstanceId, actionId: request.actionId,
        operationId: record.operation.id, status: 'running',
      });
      enqueue(record);
    } catch (cause) { finish(record, 'failed', cause instanceof Fault ? cause.code : 'APPROVAL_DENIED'); }
  }
  function execute(request: ExecuteRequest, connection: Connection, grants: Map<string, NodeGrant>): OperationData {
    actionPermission(request, grants);
    const fingerprint = canonicalJson({ ...request, requestId: '' });
    const key = request.idempotencyKey === undefined ? undefined : canonicalJson([connection.key, request.idempotencyKey]);
    const existing = key === undefined ? undefined : idempotency.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('IDEMPOTENCY_CONFLICT');
      return { operation: existing.operation };
    }
    const action = checkAction(request, grants);
    if (operations.size >= limits.maxOperations || [...operations.values()].filter(record => !terminal(record.operation)).length >= limits.maxPendingOperations) fail('RESOURCE_LIMIT');
    const approvalRequired = needsApproval(action.public, grants.get(request.nodeId)!);
    const operation: Operation = {
      id: `op:${++sequence}`, nodeId: request.nodeId, nodeInstanceId: request.nodeInstanceId, actionId: request.actionId,
      status: approvalRequired ? 'pending_approval' : 'running', createdAt: now(), updatedAt: now(), observedRevision: revision,
    };
    if (!fits(request.requestId, { operation })) fail('RESPONSE_TOO_LARGE');
    const record: RecordOperation = {
      operation, request, connection, action, fingerprint, ...(key === undefined ? {} : { key }),
      ...(approvalRequired ? { approvalExpiresAt: now() + limits.approvalTtlMs } : {}),
    };
    operations.set(operation.id, record);
    if (key !== undefined) idempotency.set(key, record);
    if (approvalRequired) void Promise.resolve().then(() => requestApproval(record));
    else enqueue(record);
    return { operation };
  }
  function call<R extends BaseRequest, D>(method: RequestMethod, raw: R, connection: Connection, handler: (request: R, grants: Map<string, NodeGrant>) => D): Response<D> {
    let requestId = 'invalid';
    let code: ErrorCode | undefined;
    let response: Response<D>;
    let operation: Operation | undefined;
    let target: Pick<AuditEvent, 'nodeId' | 'nodeInstanceId' | 'actionId' | 'operationId'> = {};
    try {
      if (now() - windowStart >= 60000) { windowStart = now(); requests = 0; }
      if (++requests > limits.maxRequestsPerMinute) fail('RATE_LIMITED');
      try { assertJson(raw, limits.maxRequestBytes); } catch { fail('INVALID_REQUEST'); }
      if (typeof raw?.requestId === 'string' && [...raw.requestId].length > 0 && [...raw.requestId].length <= 256) requestId = raw.requestId;
      if (!validateRequest(method, raw)) fail('INVALID_REQUEST');
      const request = cloneJson(raw);
      const identifiers = request as R & Partial<ExecuteRequest> & { operationId?: string };
      target = {
        ...(identifiers.nodeId === undefined ? {} : { nodeId: identifiers.nodeId }),
        ...(identifiers.nodeInstanceId === undefined ? {} : { nodeInstanceId: identifiers.nodeInstanceId }),
        ...(identifiers.actionId === undefined ? {} : { actionId: identifiers.actionId }),
        ...(identifiers.operationId === undefined ? {} : { operationId: identifiers.operationId }),
      };
      if (request.instanceId !== instanceId) fail(method === 'changes' ? 'RESYNC_REQUIRED' : 'STALE_INSTANCE');
      sweep();
      const grants = scope(connection);
      const data = handler(request, grants);
      if (!fits(requestId, data)) fail('RESPONSE_TOO_LARGE');
      response = { ...envelope(requestId), ok: true, data: cloneJson(data) };
      if (method === 'execute' || method === 'getOperation') operation = (data as OperationData).operation;
    } catch (cause) {
      code = cause instanceof Fault ? cause.code : 'INTERNAL_ERROR';
      response = { ...envelope(requestId), ok: false, error: error(code) };
    }
    emitAudit({
      phase: 'request', requestId, sessionId: connection.session.id, subject: connection.session.subject, method, at: now(), ...target,
      ...(code === undefined ? {} : { code }),
      ...(operation === undefined ? {} : { operationId: operation.id, nodeId: operation.nodeId, nodeInstanceId: operation.nodeInstanceId, actionId: operation.actionId, status: operation.status }),
    });
    return response;
  }
  function connect(session: Session): RuntimeClient {
    identifier(session.id);
    identifier(session.subject);
    if (!Number.isSafeInteger(session.expiresAt)) throw new TypeError('Invalid session expiry.');
    const trustedSession = cloneJson({ id: session.id, subject: session.subject, expiresAt: session.expiresAt });
    const connection: Connection = { session: trustedSession, key: canonicalJson(trustedSession), scopeVersion: 0 };
    return {
      describe: request => call('describe', request, connection, (value, grants) => describe(value, connection, grants)),
      query: request => call('query', request, connection, (value, grants) => query(value, connection, grants)),
      execute: request => call('execute', request, connection, (value, grants) => execute(value, connection, grants)),
      changes: request => call('changes', request, connection, (value, grants) => changes(value, connection, grants)),
      getOperation: request => call('getOperation', request, connection, (value, grants) => {
        const record = operations.get(value.operationId);
        if (!record || record.connection.key !== connection.key) fail('NOT_FOUND');
        actionPermission(record.request, grants);
        return { operation: record.operation };
      }),
    };
  }
  return {
    instanceId, get revision() { return revision; }, registerNode, connect,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}
