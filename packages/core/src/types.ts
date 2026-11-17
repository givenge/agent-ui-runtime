export const PROTOCOL_VERSION = '0.1' as const;

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }
export type JsonSchema = boolean | JsonObject;

export interface AppDescription {
  id: string;
  name: string;
  description?: string;
}

export interface Session {
  id: string;
  subject: string;
  expiresAt: number;
}

export type ApprovalMode = 'ask-user' | 'full-access';

export interface NodeGrant {
  fields: string[];
  actions: string[];
  requireApproval?: string[];
}
export type Grants = Record<string, NodeGrant>;

export interface ActionContext {
  session: Session;
  operationId: string;
  nodeId: string;
  nodeInstanceId: string;
  actionId: string;
  expectedRevision?: number;
  idempotencyKey?: string;
}

export interface PublicAction {
  id: string;
  description: string;
  inputSchema: JsonSchema;
  resultSchema: JsonSchema;
  sideEffect: boolean;
  requiresApproval?: boolean;
  requiresRevision?: boolean;
  available?: boolean;
}

export interface ActionDefinition extends PublicAction {
  handler: (params: JsonValue, context: ActionContext) => JsonValue | Promise<JsonValue>;
}

export interface NodeDefinition {
  id: string;
  parentId?: string;
  role: string;
  description: string;
  state: JsonObject;
  available?: boolean;
  actions?: ActionDefinition[];
}

export type NodePatch = Partial<Pick<NodeDefinition, 'description' | 'state' | 'available' | 'actions'>>;

export interface NodeHandle {
  instanceId: string;
  update: (patch: NodePatch) => void;
  unregister: () => void;
}

export interface NodeDescription {
  id: string;
  instanceId: string;
  parentId?: string;
  role: string;
  description: string;
  available: boolean;
  actions: PublicAction[];
}

export interface NodeState {
  id: string;
  instanceId: string;
  parentId?: string;
  state: JsonObject;
}

export interface PublicNode extends NodeDescription { state: JsonObject }

export interface Cursor {
  instanceId: string;
  revision: number;
  scopeVersion: number;
}

export interface BaseRequest {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  instanceId: string;
}

export interface DescribeRequest extends BaseRequest {
  nodeId?: string;
  offset?: number;
  limit?: number;
  cursor?: Cursor;
}

export interface QueryRequest extends DescribeRequest {
  fields?: string[];
  list?: { field: string; offset?: number; limit?: number };
}

export interface ExecuteRequest extends BaseRequest {
  nodeId: string;
  nodeInstanceId: string;
  actionId: string;
  params: JsonValue;
  expectedRevision?: number;
  idempotencyKey?: string;
}

export interface GetOperationRequest extends BaseRequest { operationId: string }
export interface ChangesRequest extends BaseRequest { cursor: Cursor; limit?: number }

export interface DescribeData {
  app: AppDescription;
  nodes: NodeDescription[];
  cursor: Cursor;
  truncated: boolean;
  nextOffset?: number;
}

export interface QueryData {
  nodes: NodeState[];
  cursor: Cursor;
  truncated: boolean;
  nextOffset?: number;
  page?: { field: string; offset: number; total: number; nextOffset?: number };
}

export type ChangeEvent =
  | { type: 'added' | 'updated'; node: PublicNode }
  | { type: 'removed'; nodeId: string; nodeInstanceId: string };

export interface ChangeBatch { revision: number; events: ChangeEvent[] }
export interface ChangesData { batches: ChangeBatch[]; cursor: Cursor; truncated: boolean }

export type ErrorCode =
  | 'INVALID_REQUEST' | 'UNAUTHENTICATED' | 'FORBIDDEN' | 'NOT_FOUND'
  | 'STALE_INSTANCE' | 'CONFLICT' | 'RESYNC_REQUIRED' | 'UNAVAILABLE'
  | 'INVALID_PARAMS' | 'INVALID_RESULT' | 'APPROVAL_REQUIRED' | 'APPROVAL_DENIED'
  | 'APPROVAL_EXPIRED' | 'IDEMPOTENCY_CONFLICT' | 'RATE_LIMITED' | 'RESOURCE_LIMIT'
  | 'RESPONSE_TOO_LARGE' | 'BUSINESS_FAILED' | 'UNKNOWN_RESULT' | 'INTERNAL_ERROR';

export interface RuntimeError { code: ErrorCode; message: string }

export type OperationStatus = 'pending_approval' | 'running' | 'succeeded' | 'failed' | 'unknown';

export interface Operation {
  id: string;
  nodeId: string;
  nodeInstanceId: string;
  actionId: string;
  status: OperationStatus;
  createdAt: number;
  updatedAt: number;
  observedRevision: number;
  result?: JsonValue;
  error?: RuntimeError;
}

export interface OperationData { operation: Operation }

export type Response<T> = {
  protocolVersion: typeof PROTOCOL_VERSION;
  requestId: string;
  instanceId: string;
  revision: number;
} & ({ ok: true; data: T } | { ok: false; error: RuntimeError });

export type RequestMethod = 'describe' | 'query' | 'execute' | 'getOperation' | 'changes';

export interface RuntimeClient {
  describe: (request: DescribeRequest) => Response<DescribeData>;
  query: (request: QueryRequest) => Response<QueryData>;
  execute: (request: ExecuteRequest) => Response<OperationData>;
  getOperation: (request: GetOperationRequest) => Response<OperationData>;
  changes: (request: ChangesRequest) => Response<ChangesData>;
}

export interface ConfirmationRequest extends ActionContext {
  params: JsonValue;
  expiresAt: number;
}

export interface AuditEvent {
  phase: 'request' | 'approval' | 'completion';
  requestId: string;
  sessionId: string;
  subject: string;
  method: RequestMethod;
  at: number;
  nodeId?: string;
  nodeInstanceId?: string;
  actionId?: string;
  operationId?: string;
  status?: OperationStatus;
  code?: ErrorCode;
  approvalMode?: ApprovalMode;
}

export interface RuntimeLimits {
  maxNodes: number;
  maxPageSize: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxStateBytes: number;
  maxHistoryBatches: number;
  maxHistoryBytes: number;
  maxOperations: number;
  maxPendingOperations: number;
  operationTtlMs: number;
  approvalTtlMs: number;
  maxRequestsPerMinute: number;
}

export interface RuntimeOptions {
  instanceId: string;
  app: AppDescription;
  policy?: (session: Session) => Grants;
  approvalMode?: ApprovalMode;
  confirm?: (request: ConfirmationRequest) => Promise<boolean>;
  audit?: (event: AuditEvent) => void;
  now?: () => number;
  limits?: Partial<RuntimeLimits>;
}

export interface Runtime {
  readonly instanceId: string;
  readonly revision: number;
  connect: (session: Session) => RuntimeClient;
  registerNode: (definition: NodeDefinition) => NodeHandle;
  subscribe: (listener: (revision: number) => void) => () => void;
}
