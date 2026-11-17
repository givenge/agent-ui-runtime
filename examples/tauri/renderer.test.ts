// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from 'vitest';
import { listen } from '@tauri-apps/api/event';
import { mountDesktop } from '../desktop/renderer.js';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn() }));
vi.mock('../desktop/renderer.js', () => ({ mountDesktop: vi.fn() }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  document.body.innerHTML = '<div id="root"></div>';
  vi.mocked(listen).mockResolvedValue(() => {});
  vi.mocked(mountDesktop).mockResolvedValue(undefined);
});

it.each(['listen', 'mount'] as const)('shows a safe startup error when %s fails', async stage => {
  const error = new Error('<img src=x onerror=alert(1)> private startup details');
  if (stage === 'listen') vi.mocked(listen).mockRejectedValue(error);
  else vi.mocked(mountDesktop).mockRejectedValue(error);
  await expect(import('./renderer.js')).resolves.toBeDefined();
  const root = document.getElementById('root')!;
  expect(root.getAttribute('role')).toBe('alert');
  expect(root.textContent).toBe('Tauri 启动失败，请重新载入。');
  expect(root.querySelector('img')).toBeNull();
});
