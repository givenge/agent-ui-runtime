import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';
import { assertJson } from '../../packages/core/src/validation.js';
import type { ActionContext, ApprovalMode, ConfirmationRequest, Session } from '@agent-ui-runtime/core';
import { checkUrl, exact, identifier, maxPayloadBytes, record } from '../web/bridge/protocol.js';
import { createNativeAuthority, type NativePrompt } from './authority.js';

const authority = createNativeAuthority(undefined, undefined, process.env.AGENT_UI_APPROVAL_MODE as ApprovalMode | undefined);
const rendererUrl = pathToFileURL(join(__dirname, 'renderer/index.html')).href;
let window: BrowserWindow;
let connection: { socket: WebSocket; timer: ReturnType<typeof setTimeout>; reject: (reason: Error) => void } | undefined;
const prompts = new Map<AbortController, Session | null>();

function closeBridge(): void {
  authority.clear();
  for (const controller of prompts.keys()) controller.abort();
  prompts.clear();
  const previous = connection;
  connection = undefined;
  if (previous) {
    clearTimeout(previous.timer);
    previous.reject(new Error('Bridge disconnected.'));
    previous.socket.terminate();
  }
  if (window && !window.isDestroyed()) window.webContents.send('runtime:message', { type: 'disconnected' });
}

function trusted(event: IpcMainInvokeEvent, input?: unknown): void {
  if (!window || window.isDestroyed() || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame
    || event.senderFrame.url !== rendererUrl || window.webContents.getURL() !== rendererUrl) throw new Error('Native caller denied.');
  if (input !== undefined) assertJson(input, maxPayloadBytes);
}

const prompt: NativePrompt = async (device, session, expiresAt) => {
  if (window.isDestroyed() || prompts.size >= 16) return false;
  const controller = new AbortController();
  prompts.set(controller, session);
  const timer = setTimeout(() => controller.abort(), Math.max(0, expiresAt - Date.now()));
  try {
    const result = await dialog.showMessageBox(window, {
      type: 'warning', title: '确认删除测试设备', buttons: ['拒绝删除', '批准删除'], defaultId: 0, cancelId: 0,
      noLink: true, signal: controller.signal,
      message: session ? `Agent 会话 ${session.subject} 请求删除测试设备` : '应用页面请求删除测试设备',
      detail: `${device.name}\nID: ${device.id}\n状态: ${device.status}\n最后在线: ${device.lastSeenAt}\n仅影响当前原生进程的虚构数据。`,
    });
    return !controller.signal.aborted && result.response === 1;
  } finally { clearTimeout(timer); prompts.delete(controller); }
};

async function connect(instanceId: string): Promise<void> {
  if (!identifier(instanceId)) throw new Error('Invalid application instance.');
  closeBridge();
  authority.bind(instanceId);
  const path = process.env.AGENT_UI_BRIDGE_FILE;
  if (!path || !isAbsolute(path)) throw new Error('Set AGENT_UI_BRIDGE_FILE to the absolute app.json path.');
  const credentials: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!record(credentials) || !exact(credentials, ['url', 'token']) || typeof credentials.url !== 'string'
    || typeof credentials.token !== 'string' || credentials.token.length < 32) throw new Error('Invalid bridge credentials.');
  checkUrl(credentials.url);
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(credentials.url as string, { origin: 'http://127.0.0.1:5173', maxPayload: maxPayloadBytes, perMessageDeflate: false });
    let ready = false;
    const timer = setTimeout(() => { if (connection?.socket === socket) closeBridge(); }, 5000);
    connection = { socket, timer, reject };
    socket.on('open', () => socket.send(JSON.stringify({ type: 'authenticate', role: 'app', token: credentials.token, instanceId })));
    socket.on('error', () => { if (connection?.socket === socket) closeBridge(); });
    socket.on('close', () => { clearTimeout(timer); if (connection?.socket === socket) closeBridge(); });
    socket.on('message', (data, binary) => {
      if (connection?.socket !== socket) return;
      try {
        const bytes = Array.isArray(data) ? data.reduce((total, part) => total + part.byteLength, 0) : data.byteLength;
        if (binary || bytes > maxPayloadBytes) throw new Error('Invalid bridge message.');
        const message: unknown = JSON.parse(data.toString());
        if (!record(message)) throw new Error('Invalid bridge message.');
        if (!ready) {
          if (!exact(message, ['type', 'instanceId']) || message.type !== 'ready' || message.instanceId !== instanceId) throw new Error('Bridge binding failed.');
          ready = true;
          clearTimeout(timer);
          resolve();
          return;
        }
        if (message.type === 'sessions') {
          authority.receiveSessions(message);
          for (const [controller, session] of prompts) if (session && !authority.active(session)) controller.abort();
        } else if (message.type === 'request') authority.receiveRequest(message);
        else throw new Error('Bridge disconnected.');
        if (!window.isDestroyed()) window.webContents.send('runtime:message', message);
      } catch { closeBridge(); }
    });
  });
}

// Every privileged method checks the fixed top-level document independently of Preload.
function handle(channel: string, action: (input: unknown) => unknown): void {
  ipcMain.handle(channel, async (event, input: unknown) => {
    try { trusted(event, input); return await action(input); }
    catch { throw new Error('Native request rejected.'); }
  });
}
handle('desktop:snapshot', () => authority.store.read());
handle('desktop:connect', input => connect(input as string));
handle('desktop:send', input => {
  if (!connection || connection.socket.readyState !== WebSocket.OPEN) throw new Error('Bridge disconnected.');
  if (authority.response(input)) {
    const data = JSON.stringify(input);
    if (connection.socket.bufferedAmount > maxPayloadBytes * 2) { closeBridge(); throw new Error('Bridge resource limit.'); }
    connection.socket.send(data);
  }
});
handle('desktop:confirm', input => authority.confirm(input as ConfirmationRequest, prompt));
handle('desktop:remove', input => authority.remove(input as { id: string; expectedVersion: number; context: ActionContext }));
handle('desktop:remove-human', input => authority.removeHuman(input as { id: string; expectedVersion: number }, prompt));

async function start(): Promise<void> {
  await app.whenReady();
  window = new BrowserWindow({
    width: 1280, height: 950,
    webPreferences: { preload: join(__dirname, '../preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => { event.preventDefault(); closeBridge(); });
  window.webContents.on('will-frame-navigate', details => { if (!details.isMainFrame || details.url !== rendererUrl) details.preventDefault(); });
  window.webContents.on('did-start-navigation', details => { if (details.isMainFrame) closeBridge(); });
  window.webContents.on('render-process-gone', closeBridge);
  window.on('closed', () => { closeBridge(); app.quit(); });
  await window.loadURL(rendererUrl);
  app.on('before-quit', closeBridge);
}
void start().catch(() => { console.error('Electron startup failed.'); app.exit(1); });
