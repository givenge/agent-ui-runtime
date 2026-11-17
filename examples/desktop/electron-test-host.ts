import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { _electron } from '@playwright/test';

const appFile = process.argv[2];
assert.ok(appFile && isAbsolute(appFile), 'Provide the native bridge app.json absolute path.');
const testEnvironment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
const application = await _electron.launch({ args: ['examples/electron'], env: { ...testEnvironment, AGENT_UI_BRIDGE_FILE: appFile } });
const page = await application.firstWindow();
page.on('pageerror', error => console.error(`Electron renderer: ${error.message}`));
try {
await page.getByText('Electron 宿主已连接', { exact: false }).waitFor();
assert.equal(await page.locator('tbody tr').count(), 7);
assert.deepEqual(await page.evaluate(() => ({
  node: typeof (window as Window & { require?: unknown }).require,
  process: typeof (window as Window & { process?: unknown }).process,
  methods: Object.keys(window.desktopHost).sort(),
})), { node: 'undefined', process: 'undefined', methods: ['confirm', 'connect', 'onMessage', 'remove', 'removeHuman', 'send', 'snapshot'] });
assert.equal(await page.evaluate(async () => {
  try {
    await window.desktopHost.remove({ id: 'dev-wj-001', expectedVersion: 0, context: {
      session: { id: 'forged', subject: 'operator', expiresAt: Date.now() + 60000 }, operationId: 'forged',
      nodeId: 'devices', nodeInstanceId: 'node:2', actionId: 'delete', expectedRevision: 1, idempotencyKey: 'forged',
    } });
    return false;
  } catch { return true; }
}), true, 'A Renderer cannot delete without an authenticated request and native approval.');
assert.equal(await application.evaluate(async ({ app, BrowserWindow }) => {
  const main = BrowserWindow.getAllWindows()[0]!;
  const other = new BrowserWindow({ show: false, webPreferences: {
    preload: `${app.getAppPath()}/preload.cjs`, contextIsolation: true, nodeIntegration: false, sandbox: true,
  } });
  try {
    await other.loadURL(main.webContents.getURL());
    return await other.webContents.executeJavaScript('window.desktopHost.snapshot().then(() => false, () => true)');
  } finally { other.destroy(); }
}), true, 'The same local document in another window cannot use the privileged Main bridge.');
console.log(JSON.stringify({ host: 'Electron', ready: true, controls: 'filter | screenshot | reload | close; native dialogs require actual UI decisions' }));
} catch (error) {
  console.error(await page.evaluate(() => ({ body: document.body.innerText, preload: typeof window.desktopHost })));
  await application.close();
  throw error;
}
let commands = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', input => {
  for (const command of String(input).trim().split('\n')) commands = commands.then(async () => {
    if (command === 'filter') {
      await page.getByLabel('名称包含').fill('AB');
      await page.getByRole('button', { name: '查询设备' }).click();
      await page.getByText('AB-Gateway', { exact: true }).waitFor();
      assert.deepEqual(await page.locator('tbody small').allTextContents(), ['dev-other']);
      console.log('Electron human filter committed.');
    } else if (command === 'screenshot') {
      await mkdir('docs/verification', { recursive: true });
      await page.screenshot({ path: 'docs/verification/p3-electron.png', fullPage: true });
      console.log('Saved Electron renderer screenshot.');
    } else if (command === 'reload') {
      await page.reload();
      await page.getByText('Electron 宿主已连接', { exact: false }).waitFor();
      assert.equal(await page.locator('tbody tr').count(), 6);
      console.log('Electron reloaded with native business data preserved.');
    } else if (command === 'close') {
      await application.close(); process.exit(0);
    } else throw new Error('Unknown test command.');
  }).catch(() => { console.error('Electron test command failed.'); });
});
process.once('SIGINT', () => { void application.close().then(() => process.exit(0)); });
process.once('SIGTERM', () => { void application.close().then(() => process.exit(0)); });
