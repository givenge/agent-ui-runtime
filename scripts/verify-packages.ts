import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temporary = mkdtempSync(join(tmpdir(), 'agent-ui-runtime-pack-'));
const names = ['core', 'react', 'mcp'];
const checked: object[] = [];

function run(command: string, args: string[], cwd = root): string {
  return execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

try {
  run('pnpm', ['-r', 'build']);
  const tarballs = names.map(name => {
    const directory = join(root, 'packages', name);
    const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    assert.equal(metadata.private, true);
    assert.equal(metadata.license, 'UNLICENSED');
    run('pnpm', ['pack', '--pack-destination', temporary], directory);
    const tarball = join(temporary, `agent-ui-runtime-${name}-${metadata.version}.tgz`);
    const files = run('tar', ['-tzf', tarball]).trim().split('\n');
    assert(files.includes('package/dist/index.js'));
    assert(files.includes('package/dist/index.d.ts'));
    assert(files.includes('package/README.md'));
    assert(files.every(file => file === 'package/package.json' || file === 'package/README.md' || file.startsWith('package/dist/')));
    const packed = JSON.parse(run('tar', ['-xOzf', tarball, 'package/package.json']));
    for (const version of Object.values({ ...packed.dependencies, ...packed.peerDependencies })) {
      assert.match(String(version), /^\d+\.\d+\.\d+$/);
    }
    for (const entry of Object.values(packed.exports)) {
      for (const target of typeof entry === 'string' ? [entry] : Object.values(entry as object)) {
        assert(files.includes(`package/${String(target).slice(2)}`));
      }
    }
    checked.push({ name: packed.name, version: packed.version, files, dependencies: packed.dependencies, peerDependencies: packed.peerDependencies ?? {} });
    return tarball;
  });

  writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--ignore-scripts', '--package-lock=false', '--no-audit', '--no-fund', ...tarballs, 'react@19.2.0', '@types/react@19.2.2'], temporary);
  const dependencyLicenses = JSON.parse(run('npm', ['query', '*'], temporary))
    .filter((entry: { name?: string }) => entry.name)
    .map((entry: { name: string; version: string; license?: string }) => {
      assert.equal(typeof entry.license, 'string', `Missing license metadata: ${entry.name}`);
      return { name: entry.name, version: entry.version, license: entry.license };
    });
  writeFileSync(join(temporary, 'consumer.mjs'), `
import assert from 'node:assert/strict';
import { createRuntime, OperationUncertain, PROTOCOL_VERSION, canonicalJson } from '@agent-ui-runtime/core';
import schema from '@agent-ui-runtime/core/protocol.schema.json' with { type: 'json' };
import { RuntimeProvider, useNode, useRuntime } from '@agent-ui-runtime/react';
import { createRuntimeMcpServer } from '@agent-ui-runtime/mcp';
assert.equal(PROTOCOL_VERSION, '0.1');
assert.equal(schema.definitions.describeRequest.properties.protocolVersion.const, PROTOCOL_VERSION);
assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');
assert(new OperationUncertain() instanceof Error);
for (const value of [RuntimeProvider, useNode, useRuntime, createRuntimeMcpServer]) assert.equal(typeof value, 'function');
const runtime = createRuntime({ instanceId: 'packed', app: { id: 'packed', name: 'Packed application' }, policy: () => ({ item: { fields: ['count'], actions: [] } }) });
runtime.registerNode({ id: 'item', role: 'region', description: 'Packed node', state: { count: 1 } });
const client = runtime.connect({ id: 'trusted', subject: 'tester', expiresAt: Date.now() + 60000 });
const response = client.query({ protocolVersion: PROTOCOL_VERSION, instanceId: 'packed', requestId: 'packed-query' });
assert.equal(response.ok, true);
assert.equal(response.data.nodes[0].state.count, 1);
const mcp = createRuntimeMcpServer({ client, instanceId: 'packed' });
await mcp.close();
for (const name of ['core', 'react', 'mcp']) {
  await assert.rejects(import('@agent-ui-runtime/' + name + '/dist/index.js'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
}
`);
  run(process.execPath, ['consumer.mjs'], temporary);
  writeFileSync(join(temporary, 'consumer.mts'), `
import { createRuntime, type ApprovalMode, type Runtime, type RuntimeClient, type QueryRequest } from '@agent-ui-runtime/core';
import { RuntimeProvider, useNode, useRuntime } from '@agent-ui-runtime/react';
import { createRuntimeMcpServer, type AsyncRuntimeClient } from '@agent-ui-runtime/mcp';
const approvalMode: ApprovalMode = 'full-access';
const runtime: Runtime = createRuntime({ instanceId: 'typed', app: { id: 'typed', name: 'Typed consumer' }, policy: () => ({}), approvalMode });
const client: RuntimeClient = runtime.connect({ id: 's', subject: 'tester', expiresAt: 1 });
const asyncClient: AsyncRuntimeClient = client;
const request: QueryRequest = { protocolVersion: '0.1', instanceId: 'typed', requestId: 'q' };
client.query(request);
RuntimeProvider({ runtime });
const hooks: [typeof useNode, typeof useRuntime] = [useNode, useRuntime];
void hooks;
void createRuntimeMcpServer({ client: asyncClient, instanceId: 'typed' });
`);
  run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '--strict', '--skipLibCheck', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', 'consumer.mts'], temporary);
  const report = { verified: true, node: process.version, packages: checked, dependencyLicenses, checks: ['actual tarball contents', 'exact packed dependencies', 'clean npm consumer install', 'dependency license metadata', 'runtime and JSON Schema imports', 'public TypeScript declarations', 'internal subpath rejection'], license: 'UNLICENSED: private trial; public license not selected' };
  mkdirSync(join(root, 'docs/verification'), { recursive: true });
  writeFileSync(join(root, 'docs/verification/p4-packages.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ verified: true, packages: checked.length, dependencyLicenseRecords: dependencyLicenses.length, checks: report.checks, report: 'docs/verification/p4-packages.json' }, null, 2));
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
