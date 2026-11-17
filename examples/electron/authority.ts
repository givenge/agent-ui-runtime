import { canonicalJson, type ActionContext, type ApprovalMode, type ConfirmationRequest, type ExecuteRequest, type Session } from '@agent-ui-runtime/core';
import { assertJson, cloneJson, validateRequest } from '../../packages/core/src/validation.js';
import { exact, identifier, isSession, maxPayloadBytes, methods, record } from '../web/bridge/protocol.js';
import { createDeviceStore, type Device } from '../web/src/devices.js';

type Store = ReturnType<typeof createDeviceStore>;
type Removal = { result: { deletedId: string }; snapshot: ReturnType<Store['read']> };
const approvalTtlMs = 5 * 60_000;
type Approval = {
  request: ExecuteRequest; session: Session; version: number; generation: number; expiresAt: number;
  operationId?: string; revoked: boolean; approved: boolean; dispatched: boolean;
  decision?: Promise<boolean>; result?: Removal['result'];
};
type Pending = {
  connectionId: string; requestId: string; instanceId: string; method: string; approval?: Approval;
  timer: ReturnType<typeof setTimeout>;
};
export type NativePrompt = (device: Device, session: Session | null, expiresAt: number) => Promise<boolean>;

function denied(): never { throw new Error('Native authorization denied.'); }
function key(session: Session, idempotencyKey: string): string { return canonicalJson([session, idempotencyKey]); }
function fingerprint(request: ExecuteRequest): string { return canonicalJson({ ...request, requestId: '' }); }
function contextKeys(input: Record<string, unknown>, confirmation: boolean): boolean {
  return exact(input, ['session', 'operationId', 'nodeId', 'nodeInstanceId', 'actionId', 'expectedRevision', 'idempotencyKey', ...(confirmation ? ['params', 'expiresAt'] : [])]);
}

export function createNativeAuthority(store = createDeviceStore(), now = Date.now, approvalMode: ApprovalMode = 'ask-user') {
  if (approvalMode !== 'ask-user' && approvalMode !== 'full-access') throw new TypeError('Invalid approval mode.');
  let instanceId: string | undefined;
  let generation = 0;
  const connections = new Map<string, Session>();
  const approvals = new Map<string, Approval>();
  const pending = new Map<string, Pending>();

  function active(session: Session): boolean {
    return session.expiresAt > now() && [...connections.values()].some(current => canonicalJson(current) === canonicalJson(session));
  }
  function revoke(approval: Approval): void {
    approval.revoked = true;
    approval.approved = false;
  }
  function clear(): void {
    generation++;
    instanceId = undefined;
    connections.clear();
    for (const approval of approvals.values()) revoke(approval);
    approvals.clear();
    for (const request of pending.values()) clearTimeout(request.timer);
    pending.clear();
  }
  function valid(approval: Approval): boolean {
    return !approval.revoked && approval.generation === generation && active(approval.session)
      && approval.session.subject === 'operator' && approval.expiresAt > now();
  }
  function match(input: unknown, confirmation: boolean): Approval {
    assertJson(input, maxPayloadBytes);
    if (!record(input) || !contextKeys(input, confirmation) || !isSession(input.session)
      || !identifier(input.idempotencyKey) || !identifier(input.operationId)) denied();
    const approval = approvals.get(key(input.session, input.idempotencyKey));
    if (!approval || !valid(approval) || input.nodeId !== approval.request.nodeId
      || input.nodeInstanceId !== approval.request.nodeInstanceId || input.actionId !== approval.request.actionId
      || input.expectedRevision !== approval.request.expectedRevision
      || (approval.operationId !== undefined && input.operationId !== approval.operationId)) denied();
    if (confirmation && (canonicalJson(input.params) !== canonicalJson(approval.request.params)
      || typeof input.expiresAt !== 'number' || !Number.isSafeInteger(input.expiresAt))) denied();
    return approval;
  }
  function receiveSessions(input: unknown): void {
    assertJson(input, maxPayloadBytes);
    if (!record(input) || !exact(input, ['type', 'connections']) || input.type !== 'sessions' || !Array.isArray(input.connections)) denied();
    const next = new Map<string, Session>();
    for (const item of input.connections) {
      if (!record(item) || !exact(item, ['connectionId', 'session']) || !identifier(item.connectionId)
        || !isSession(item.session) || next.has(item.connectionId)) denied();
      const previous = connections.get(item.connectionId);
      if (previous && canonicalJson(previous) !== canonicalJson(item.session)) denied();
      next.set(item.connectionId, cloneJson(item.session));
    }
    connections.clear();
    for (const [id, session] of next) connections.set(id, session);
    for (const approval of approvals.values()) if (!active(approval.session)) revoke(approval);
  }
  function receiveRequest(input: unknown): void {
    assertJson(input, maxPayloadBytes);
    if (!record(input) || !exact(input, ['type', 'id', 'connectionId', 'instanceId', 'method', 'request'])
      || input.type !== 'request' || !identifier(input.id) || !identifier(input.connectionId)
      || input.instanceId !== instanceId || !methods.includes(input.method as typeof methods[number])
      || !record(input.request) || input.request.instanceId !== instanceId || !identifier(input.request.requestId)) denied();
    const session = connections.get(input.connectionId);
    if (!session || !active(session) || pending.has(input.id) || pending.size >= 64) denied();
    let approval: Approval | undefined;
    if (input.method === 'execute' && validateRequest('execute', input.request)) {
      const request = input.request as unknown as ExecuteRequest;
      if (request.nodeId === 'devices' && request.actionId === 'delete' && session.subject === 'operator'
        && record(request.params) && exact(request.params, ['id']) && identifier(request.params.id)
        && identifier(request.idempotencyKey) && request.expectedRevision !== undefined) {
        const id = key(session, request.idempotencyKey);
        const previous = approvals.get(id);
        if (previous && fingerprint(previous.request) === fingerprint(request)) approval = previous;
        else if (!previous && approvals.size < 1000) {
          approval = { request: cloneJson(request), session: cloneJson(session), version: store.read().version,
            generation, expiresAt: now() + approvalTtlMs, revoked: false, approved: false, dispatched: false };
          approvals.set(id, approval);
        }
      }
    }
    if (input.method === 'getOperation' && validateRequest('getOperation', input.request)) {
      const operationId = input.request.operationId;
      approval = [...approvals.values()].find(item => item.operationId === operationId
        && canonicalJson(item.session) === canonicalJson(session));
    }
    const id = input.id;
    const item: Pending = { connectionId: input.connectionId, requestId: input.request.requestId, instanceId: input.instanceId as string, method: input.method as string,
      ...(approval === undefined ? {} : { approval }), timer: setTimeout(() => {
        pending.delete(id);
        if (approval && !approval.dispatched) revoke(approval);
      }, 15_000) };
    item.timer.unref();
    pending.set(id, item);
  }
  function response(input: unknown): boolean {
    assertJson(input, maxPayloadBytes);
    if (!record(input) || !exact(input, ['type', 'id', 'connectionId', 'instanceId', 'response'])
      || input.type !== 'response' || !identifier(input.id) || !record(input.response)) denied();
    const item = pending.get(input.id);
    if (!item) return false;
    if (input.connectionId !== item.connectionId || input.instanceId !== item.instanceId
      || input.response.instanceId !== item.instanceId || input.response.requestId !== item.requestId
      || input.response.protocolVersion !== '0.1' || typeof input.response.ok !== 'boolean'
      || !Number.isSafeInteger(input.response.revision)) denied();
    pending.delete(input.id);
    clearTimeout(item.timer);
    const approval = item.approval;
    if (approval) {
      const operation = record(input.response.data) ? input.response.data.operation : undefined;
      const missing = item.method === 'getOperation' && input.response.ok === false
        && exact(input.response, ['protocolVersion', 'requestId', 'instanceId', 'revision', 'ok', 'error'])
        && record(input.response.error) && exact(input.response.error, ['code', 'message'])
        && input.response.error.code === 'NOT_FOUND' && typeof input.response.error.message === 'string';
      const accepted = input.response.ok === true && record(operation) && identifier(operation.id)
        && operation.nodeId === approval.request.nodeId && operation.nodeInstanceId === approval.request.nodeInstanceId
        && operation.actionId === 'delete' && (approval.operationId === undefined || operation.id === approval.operationId)
        && (operation.status === 'pending_approval' || approval.dispatched);
      if (!approval.dispatched) {
        approval.dispatched = accepted;
        if (accepted && record(operation)) approval.operationId = operation.id as string;
        else revoke(approval);
      } else if (!accepted && !missing) denied();
      if (!approval.result && (missing || (record(operation) && ['failed', 'unknown'].includes(operation.status as string)))) revoke(approval);
    }
    return true;
  }
  async function confirm(input: ConfirmationRequest, prompt: NativePrompt): Promise<boolean> {
    const approval = match(input, true);
    approval.expiresAt = Math.min(approval.expiresAt, input.expiresAt);
    if (!approval.dispatched || !valid(approval)) denied();
    if (approval.operationId !== input.operationId) denied();
    if (!approval.decision) approval.decision = (async () => {
      try {
        if (store.read().version !== approval.version) return false;
        const device = store.detail((approval.request.params as { id: string }).id);
        const approved = approvalMode === 'full-access' || await prompt(device, cloneJson(approval.session), approval.expiresAt);
        approval.approved = approved === true && valid(approval) && store.read().version === approval.version;
        return approval.approved;
      } catch { return false; }
    })();
    return approval.decision;
  }
  function remove(input: { id: string; expectedVersion: number; context: ActionContext }): Removal {
    assertJson(input, maxPayloadBytes);
    if (!record(input) || !exact(input, ['id', 'expectedVersion', 'context']) || !identifier(input.id)) denied();
    const approval = match(input.context, false);
    if (input.id !== (approval.request.params as { id: string }).id || input.expectedVersion !== approval.version
      || approval.operationId !== input.context.operationId || !approval.approved) denied();
    if (approval.result) return { result: { ...approval.result }, snapshot: store.read() };
    if (store.read().version !== approval.version) denied();
    const result = store.remove(input.id, approval.version, key(approval.session, approval.request.idempotencyKey!));
    approval.result = result;
    return { result: { ...result }, snapshot: store.read() };
  }
  async function removeHuman(input: { id: string; expectedVersion: number }, prompt: NativePrompt): Promise<Removal | null> {
    assertJson(input, maxPayloadBytes);
    if (!record(input) || !exact(input, ['id', 'expectedVersion']) || !identifier(input.id)
      || !Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== store.read().version) denied();
    const current = generation;
    const expiresAt = now() + approvalTtlMs;
    const device = store.detail(input.id);
    if (!await prompt(device, null, expiresAt)) return null;
    if (current !== generation || now() >= expiresAt || input.expectedVersion !== store.read().version) denied();
    const result = store.remove(input.id, input.expectedVersion, `human:${crypto.randomUUID()}`);
    return { result, snapshot: store.read() };
  }
  return { store, active, clear, receiveSessions, receiveRequest, response, confirm, remove, removeHuman,
    bind(id: string) { if (!identifier(id)) denied(); clear(); instanceId = id; },
  };
}
