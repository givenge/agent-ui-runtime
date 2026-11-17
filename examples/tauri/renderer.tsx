import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type { DesktopHost } from '../desktop/host.js';
import { mountDesktop } from '../desktop/renderer.js';

const listeners = new Set<(message: unknown) => void>();
const host: DesktopHost = {
  snapshot: () => invoke('snapshot'),
  connect: instanceId => invoke('connect', { instanceId }),
  onMessage: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  send: message => invoke('respond', { message }),
  confirm: request => invoke('confirm', { request }),
  remove: input => invoke('remove', { input }),
  removeHuman: input => invoke('remove_human', { input }),
};
try {
  await listen('runtime:message', event => { for (const listener of listeners) listener(event.payload); });
  await mountDesktop(host, 'Tauri');
} catch {
  const root = document.getElementById('root')!;
  root.setAttribute('role', 'alert');
  root.textContent = 'Tauri 启动失败，请重新载入。';
}
