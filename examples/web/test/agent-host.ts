import { createServer } from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startDemoBridge } from '../server.js';

// Test-only tool access: an OS-protected socket exposes MCP data, never source or confirmation controls.
const root = fileURLToPath(new URL('../../../', import.meta.url));
const vite = spawn('pnpm', ['web'], { cwd: root, stdio: 'ignore' });
const bridge = await startDemoBridge(0);
const directory = await mkdtemp(join(tmpdir(), 'runtime-agent-tools-'));
await chmod(directory, 0o700);
const socketPath = join(directory, 'mcp.sock');
const browser = await chromium.launch();
const page = await browser.newPage();
const agent = new Client({ name: 'model-agent-tool-host', version: '1.0.0' });
const transcript: { method: string; arguments: unknown; response: unknown; elapsedMs: number; responseBytes: number }[] = [];
const userActions: string[] = [];
let closed = false;
const server = createServer(async (request, response) => {
  response.setHeader('Content-Type', 'application/json');
  try {
    if (request.method === 'GET' && request.url === '/tools') {
      response.end(JSON.stringify({ instructions: agent.getInstructions(), ...(await agent.listTools()) }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/call') { response.writeHead(404).end('{}'); return; }
    let body = '';
    for await (const chunk of request) {
      body += String(chunk);
      if (Buffer.byteLength(body) > 65536) { response.writeHead(413).end('{}'); return; }
    }
    const input: unknown = JSON.parse(body);
    if (!input || typeof input !== 'object' || !('name' in input) || !('arguments' in input)
      || typeof input.name !== 'string' || !input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) throw new Error('Invalid tool call');
    const started = performance.now();
    const result = await agent.callTool({ name: input.name, arguments: input.arguments as Record<string, unknown> });
    const output = result.structuredContent ?? result;
    transcript.push({ method: input.name, arguments: input.arguments, response: output, elapsedMs: performance.now() - started, responseBytes: Buffer.byteLength(JSON.stringify(output)) });
    response.end(JSON.stringify(output));
  } catch { response.writeHead(400).end(JSON.stringify({ error: 'Tool request failed; inspect the existing operation before retrying a write.' })); }
});

async function close() {
  if (closed) return;
  closed = true;
  server.close();
  server.closeAllConnections();
  await Promise.allSettled([agent.close(), browser.close(), bridge.close()]);
  vite.kill('SIGTERM');
  await rm(directory, { recursive: true, force: true });
}
try {
  for (let attempt = 0; ; attempt++) {
    try { if ((await fetch('http://127.0.0.1:5173')).ok) break; } catch { /* Wait for the owned dev server. */ }
    if (attempt >= 100 || vite.exitCode !== null) throw new Error('Web server did not start.');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await page.goto('http://127.0.0.1:5173');
  await page.getByText('Agent 连接', { exact: false }).first().click();
  const credentials = JSON.parse(await readFile(bridge.appFile, 'utf8')) as { url: string; token: string };
  await page.getByLabel('桥接地址').fill(credentials.url);
  await page.getByLabel('应用凭据').fill(credentials.token);
  await page.getByRole('button', { name: '连接应用' }).click();
  await page.getByText(/应用已连接/).waitFor();
  await agent.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'examples/web/mcp.ts', bridge.operatorFile], cwd: root, stderr: 'pipe' }));
  await new Promise<void>(resolve => server.listen(socketPath, resolve));
  await chmod(socketPath, 0o600);
  console.log(JSON.stringify({ socketPath, tools: 'GET /tools', invoke: 'POST /call {name,arguments}', trustedControls: 'stdin: deny | approve | filter | finish' }));
  let controls = Promise.resolve();
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', text => {
    for (const command of String(text).trim().split('\n')) controls = controls.then(async () => {
      if (command === 'deny' || command === 'approve') {
        await page.getByRole('button', { name: command === 'deny' ? '拒绝删除' : '批准删除' }).click();
        userActions.push(command);
      } else if (command === 'filter') {
        await page.getByLabel('名称包含').fill('AB');
        await page.getByRole('button', { name: '查询设备' }).click();
        await page.getByText('AB-Gateway', { exact: true }).waitFor();
        userActions.push(command);
      } else if (command === 'finish') {
        await mkdir(join(root, 'docs/verification'), { recursive: true });
        const report = { date: new Date().toISOString(), client: 'Codex model subagent using an OS-protected tool socket and the official MCP SDK stdio client', sourceProvidedToAgent: false, userActions, transcript };
        await writeFile(join(root, 'docs/verification/p2-agent-transcript.json'), JSON.stringify(report, null, 2) + '\n');
        await page.screenshot({ path: join(root, 'docs/verification/p2-agent.png'), fullPage: true });
        await close();
        console.log('Saved docs/verification/p2-agent-transcript.json');
        process.exit(0);
      } else throw new Error('Unknown control');
      console.log(`Trusted UI control completed: ${command}`);
    }).catch(() => { console.log('Trusted control failed.'); });
  });
  process.once('SIGINT', () => { void close().then(() => process.exit(0)); });
  process.once('SIGTERM', () => { void close().then(() => process.exit(0)); });
} catch (cause) { await close(); throw cause; }
