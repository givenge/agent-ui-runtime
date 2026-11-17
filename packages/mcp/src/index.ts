import { Ajv } from 'ajv';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { canonicalJson, PROTOCOL_VERSION, type RuntimeClient } from '@agent-ui-runtime/core';
import protocolSchema from '@agent-ui-runtime/core/protocol.schema.json' with { type: 'json' };

export type AsyncRuntimeClient = {
  [Method in keyof RuntimeClient]: (
    request: Parameters<RuntimeClient[Method]>[0],
  ) => ReturnType<RuntimeClient[Method]> | Promise<ReturnType<RuntimeClient[Method]>>;
};

const methods = ['describe', 'query', 'execute', 'getOperation', 'changes'] as const;
type Method = typeof methods[number];
const descriptions: Record<Method, string> = {
  describe: 'Discover authorized nodes and actions. Begin here before choosing targets. Continue a truncated page with its cursor and nextOffset.',
  query: 'Read authorized observed state. Use fields or list pagination to limit data. Continue pages with the same cursor.',
  execute: 'Invoke a discovered action. Writes require expectedRevision and idempotencyKey. Returns an operation to poll; approval mode and any user confirmation are controlled by the trusted application outside these tools.',
  getOperation: 'Read an operation owned by this authenticated session. pending_approval awaits a trusted approval decision; unknown requires reconciliation, never a blind retry.',
  changes: 'Read changes since a snapshot cursor. RESYNC_REQUIRED means fetch a new snapshot. An operation result does not guarantee the UI has committed it.',
};

const ajv = new Ajv({ strict: true, ownProperties: true });
ajv.addSchema(protocolSchema);
const validators = Object.fromEntries(methods.map(method => [
  method, ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/${method}Request` }),
])) as Record<Method, ReturnType<Ajv['compile']>>;
const responseValidator = ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/response` });
const dataValidators = Object.fromEntries(methods.map(method => [
  method, ajv.compile({ $ref: `${protocolSchema.$id}#/definitions/${method === 'execute' || method === 'getOperation' ? 'operation' : method}Data` }),
])) as Record<Method, ReturnType<Ajv['compile']>>;

function inputSchema(method: Method): Tool['inputSchema'] {
  const definitions = protocolSchema.definitions as Record<string, unknown>;
  const schema = definitions[`${method}Request`];
  const needed: Record<string, unknown> = {};
  function collect(value: unknown): void {
    if (value === null || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (key === '$ref' && typeof item === 'string' && item.startsWith('#/definitions/')) {
        const name = item.slice('#/definitions/'.length);
        if (!Object.hasOwn(needed, name)) {
          needed[name] = definitions[name];
          collect(definitions[name]);
        }
      } else collect(item);
    }
  }
  collect(schema);
  return structuredClone({ ...(schema as object), ...(Object.keys(needed).length ? { definitions: needed } : {}) }) as Tool['inputSchema'];
}

function result(value: object, isError = false): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
    ...(isError ? { isError: true } : {}),
  };
}

function adapterError(code: string, message: string, uncertain = false): CallToolResult {
  return result({ error: { code, message }, ...(uncertain ? { transportStatus: 'unknown' } : {}) }, true);
}

export function createRuntimeMcpServer({ client, instanceId }: { client: AsyncRuntimeClient; instanceId: string }): Server {
  if (typeof instanceId !== 'string' || !instanceId.length || [...instanceId].length > 256) throw new TypeError('Invalid runtime instance ID.');
  const server = new Server({ name: 'agent-ui-runtime', version: '0.1.0' }, {
    capabilities: { tools: {} },
    instructions: `Use protocolVersion ${JSON.stringify(PROTOCOL_VERSION)} and instanceId ${JSON.stringify(instanceId)} in every request. Start with describe and query; use discovered node and action instances. Session identity and permissions come from the authenticated connection, never tool arguments. Approval mode and any user confirmation are controlled by the trusted application, not a tool. Poll getOperation for running or pending_approval operations. On unknown outcomes or TRANSPORT_UNCERTAIN, keep the original idempotency key and reconcile with getOperation or business state; do not retry with a new key. The response revision is observed UI state, separate from business completion.`,
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: methods.map(name => ({
      name, description: descriptions[name], inputSchema: inputSchema(name),
      annotations: { readOnlyHint: name !== 'execute', ...(name === 'execute' ? { destructiveHint: true, idempotentHint: false } : {}) },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async request => {
    if (!methods.includes(request.params.name as Method)) return adapterError('UNKNOWN_TOOL', 'The requested runtime tool does not exist.');
    const method = request.params.name as Method;
    const args = request.params.arguments;
    try {
      if (Buffer.byteLength(canonicalJson(args)) > 64 * 1024 || !validators[method](args)) {
        return adapterError('INVALID_REQUEST', 'The tool arguments do not match the runtime protocol.');
      }
    } catch { return adapterError('INVALID_REQUEST', 'The tool arguments are not valid JSON protocol data.'); }
    if (args!.instanceId !== instanceId) return adapterError('STALE_INSTANCE', 'This connection is bound to a different runtime instance. Reconnect and discover it again.');
    try {
      const response = await client[method](structuredClone(args) as never);
      if (Buffer.byteLength(canonicalJson(response)) > 64 * 1024) {
        return adapterError('RESPONSE_TOO_LARGE', 'The application response exceeds the MCP adapter byte limit. Request a smaller projection.', method === 'execute');
      }
      if (!responseValidator(response) || response.instanceId !== instanceId || response.requestId !== args!.requestId
        || (response.ok && !dataValidators[method](response.data))) {
        return adapterError('INVALID_RESPONSE', 'The application returned an invalid response. Reconcile business state before retrying.', method === 'execute');
      }
      return result(structuredClone(response), !response.ok);
    } catch {
      return method === 'execute'
        ? adapterError('TRANSPORT_UNCERTAIN', 'The execution reply was lost or unavailable. The operation may have started; reconcile it before retrying.', true)
        : adapterError('TRANSPORT_UNAVAILABLE', 'The application connection is unavailable. Reconnect before querying again.');
    }
  });
  return server;
}
