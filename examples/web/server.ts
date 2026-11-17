import { randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBridge } from './bridge/server.js';

export async function startDemoBridge(port = 8787, expiresAt = Date.now() + 60 * 60 * 1000) {
  const appToken = randomBytes(32).toString('hex');
  const operatorToken = randomBytes(32).toString('hex');
  const readerToken = randomBytes(32).toString('hex');
  const bridge = await createBridge({
    appToken, port, allowedOrigins: ['http://127.0.0.1:5173'],
    agents: [
      { token: operatorToken, session: { id: randomUUID(), subject: 'operator', expiresAt } },
      { token: readerToken, session: { id: randomUUID(), subject: 'reader', expiresAt } },
    ],
  });
  // Keep secrets outside Vite's served workspace, with access limited to the current OS user.
  const directory = await mkdtemp(join(tmpdir(), 'agent-ui-runtime-'));
  await chmod(directory, 0o700);
  const appFile = join(directory, 'app.json');
  const operatorFile = join(directory, 'operator.json');
  const readerFile = join(directory, 'reader.json');
  try {
    await Promise.all([
      writeFile(appFile, JSON.stringify({ url: bridge.url, token: appToken }), { mode: 0o600 }),
      writeFile(operatorFile, JSON.stringify({ url: bridge.url, token: operatorToken }), { mode: 0o600 }),
      writeFile(readerFile, JSON.stringify({ url: bridge.url, token: readerToken }), { mode: 0o600 }),
    ]);
  } catch (cause) { await bridge.close(); await rm(directory, { recursive: true, force: true }); throw cause; }
  return {
    ...bridge, appFile, operatorFile, readerFile,
    async close() { await bridge.close(); await rm(directory, { recursive: true, force: true }); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bridge = await startDemoBridge();
  console.log(`Bridge: ${bridge.url}\n应用凭据文件：${bridge.appFile}\nOperator MCP 凭据文件：${bridge.operatorFile}\nReader MCP 凭据文件：${bridge.readerFile}`);
  const close = () => { void bridge.close().then(() => process.exit(0)); };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
