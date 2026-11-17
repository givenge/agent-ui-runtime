import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDemoBridge } from '../web/server.js';

const host = process.argv[2];
if (host !== 'Electron' && host !== 'Tauri') throw new Error('Usage: tsx examples/desktop/agent-host.ts Electron|Tauri');
const root = fileURLToPath(new URL('../../', import.meta.url));
const bridge = await startDemoBridge(0, Date.now() + 24 * 60 * 60 * 1000);
const directory = await mkdtemp(join(tmpdir(), 'runtime-desktop-tools-'));
await chmod(directory, 0o700);
const socketPath = join(directory, 'mcp.sock');
const agent = new Client({ name: 'desktop-model-agent-host', version: '1.0.0' });
const transcript: { method: string; arguments: unknown; response: unknown; elapsedMs: number; responseBytes: number }[] = [];
const userActions: string[] = [];
let ready = false;
let closed = false;
const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  try {
    if (!ready) { response.writeHead(503).end('{}'); return; }
    if (request.method === 'GET' && request.url === '/tools') {
      response.end(JSON.stringify({ instructions: agent.getInstructions(), ...(await agent.listTools()) })); return;
    }
    if (request.method !== 'POST' || request.url !== '/call') { response.writeHead(404).end('{}'); return; }
    let body = '';
    for await (const chunk of request) {
      body += String(chunk);
      if (Buffer.byteLength(body) > 65536) { response.writeHead(413).end('{}'); return; }
    }
    const input: unknown = JSON.parse(body);
    if (!input || typeof input !== 'object' || !('name' in input) || !('arguments' in input)
      || typeof input.name !== 'string' || !input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) throw new Error();
    const started = performance.now();
    const result = await agent.callTool({ name: input.name, arguments: input.arguments as Record<string, unknown> });
    const output = result.structuredContent ?? result;
    transcript.push({ method: input.name, arguments: input.arguments, response: output, elapsedMs: performance.now() - started, responseBytes: Buffer.byteLength(JSON.stringify(output)) });
    response.end(JSON.stringify(output));
  } catch { response.writeHead(400).end(JSON.stringify({ error: 'Tool request failed. Inspect the original operation before retrying a write.' })); }
});
async function close() {
  if (closed) return;
  closed = true;
  server.close(); server.closeAllConnections();
  await Promise.allSettled([agent.close(), bridge.close()]);
  await rm(directory, { recursive: true, force: true });
}
async function save() {
  const destination = join(root, 'docs/verification');
  await mkdir(destination, { recursive: true });
  const prefix = `p3-${host!.toLowerCase()}`;
  await writeFile(join(destination, `${prefix}-transcript.json`), JSON.stringify({ date: new Date().toISOString(), host, client: 'Codex model Agent using an OS-protected tool socket and official MCP SDK stdio client', sourceProvidedToAgent: false, userActions, transcript }, null, 2) + '\n');
  await writeFile(join(destination, `${prefix}-tools.json`), JSON.stringify({ instructions: agent.getInstructions(), ...(await agent.listTools().catch(() => ({ tools: [] }))) }, null, 2) + '\n');
  console.log(`Saved ${prefix} evidence.`);
}
console.log(JSON.stringify({ host, appFile: bridge.appFile, operatorFile: bridge.operatorFile, controls: 'Launch the native app with AGENT_UI_BRIDGE_FILE=appFile, then stdin ready. Confirm only in native dialogs; stdin filter/deny/approve records completed UI actions, finish saves evidence.' }));
let controls = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', input => {
  for (const command of String(input).trim().split('\n')) controls = controls.then(async () => {
    if (command === 'ready' && !ready) {
      await agent.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'examples/web/mcp.ts', bridge.operatorFile], cwd: root, stderr: 'pipe' }));
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
      await chmod(socketPath, 0o600);
      ready = true;
      console.log(JSON.stringify({ host, socketPath, ready: true }));
    } else if (ready && ['filter', 'deny', 'approve'].includes(command)) {
      // This records an observed native UI action; it cannot approve anything or call native IPC.
      userActions.push(command);
      console.log(`Recorded native UI action: ${command}`);
    } else if (['checkpoint', 'finish'].includes(command) && ready) {
      await save();
      if (command === 'finish') { await close(); process.exit(0); }
    } else throw new Error();
  }).catch(() => { console.log('Native test control failed; current process remains live.'); });
});
process.once('SIGINT', () => { void close().then(() => process.exit(0)); });
process.once('SIGTERM', () => { void close().then(() => process.exit(0)); });
