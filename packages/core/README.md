# Agent UI Runtime Core

Independent TypeScript runtime for explicitly registered application nodes, authorized state queries and controlled actions. It does not depend on React, DOM, Node.js, Electron or Tauri.

The ESM entry exports `createRuntime`, `OperationUncertain`, `canonicalJson`, `PROTOCOL_VERSION` and the public protocol/types. The JSON Schema is exported at `@agent-ui-runtime/core/protocol.schema.json`; internal files are not public entry points.

The exported `ApprovalMode` type is `'ask-user' | 'full-access'`. Set `createRuntime({ ..., approvalMode: 'ask-user', confirm })` to ask for actions marked `requiresApproval` or policy `requireApproval` (the default). Trusted initialization with `approvalMode: 'full-access'` runs those authorized actions without calling `confirm`; permissions, validation, revision and idempotency checks still apply. The mode is fixed for that runtime and cannot be set through agent requests. Approval audit events include the Core mode; an approval event records a trusted decision, not proof of a user click.

The trusted host creates the runtime, registers public JSON projections and calls `runtime.connect` only after authenticating a session. Its client exposes `describe`, `query`, `execute`, `getOperation` and `changes`. Permissions default to none; neither identity nor approval can come from agent request fields.

Handlers call the application's existing business service. Write actions require a revision precondition and an idempotency key, and can require a trusted approval callback. Business success and the observed UI revision are separate: read the operation, then query observed state when the next task depends on it.

Idempotency, operation retention and history are bounded and in memory. A backend or trusted desktop host must repeat authorization, enforce business version checks and persist business idempotency/audit for sensitive writes. A disconnected execution can have an unknown result; reconcile before retrying.

See the [direct example](../../examples/direct.ts) for node registration and requests, and the [Web / MCP example](../../examples/web/README.md) for authenticated transport and recovery. The current packages are private trial artifacts, version 0.1.0, with no public redistribution license selected (`UNLICENSED`).
