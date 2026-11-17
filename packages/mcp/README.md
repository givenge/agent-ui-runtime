# MCP adapter

This Node.js package exposes the authenticated Runtime client's `describe`, `query`, `execute`, `getOperation`, and `changes` methods through the official MCP TypeScript SDK. It does not authenticate network connections, create sessions, or grant approval. Supply the client and instance binding established by the trusted bridge.

```ts
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createRuntimeMcpServer } from '@agent-ui-runtime/mcp';

const server = createRuntimeMcpServer({ client, instanceId });
await server.connect(new StdioServerTransport());
```

The server's initialization instructions provide the protocol version and Runtime instance ID needed for the first discovery request. Tool schemas reuse the Core protocol and include only the definitions each tool needs. `AsyncRuntimeClient` accepts direct synchronous clients and asynchronous bridge clients.

Runtime responses are returned unchanged as both JSON text and MCP `structuredContent`; failed Runtime responses set `isError`. The adapter validates request and response shapes, response correlation, and the instance binding. Request and Runtime response JSON are limited to 64 KiB, before MCP content wrapping. Invalid tool arguments never reach the application.

Adapter failures have an `error` object rather than a fabricated Runtime response. `TRANSPORT_UNCERTAIN` on execution means the operation may have started, and includes `transportStatus: "unknown"`. Reconcile using an existing operation ID or the original idempotency key and business state. The adapter never retries and never invents an operation ID, revision, or business failure. Read failures use `TRANSPORT_UNAVAILABLE`. A malformed or oversized execution response is also marked uncertain. Exceptions and invalid response content are not exposed.

Run the package tests with `pnpm exec vitest run packages/mcp/test/mcp.test.ts`. They use the SDK's actual `Client`, `Server`, and `InMemoryTransport`; the [Web example](../../examples/web/README.md) connects the adapter to an authenticated browser bridge.

Trial version: 0.1.0, ESM, Node.js 22+. The Runtime dependency is pinned to 0.1.0 in the packed artifact, MCP SDK to 1.32.2 and Ajv to 8.17.1. Integration and recovery guidance is in the [Web / MCP example](../../examples/web/README.md). Packages remain private trial artifacts with no public redistribution license selected (`UNLICENSED`).
