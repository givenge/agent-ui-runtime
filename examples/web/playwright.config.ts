import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './test', testMatch: '*.e2e.ts', fullyParallel: false, workers: 1,
  use: { baseURL: 'http://127.0.0.1:5173', headless: true, browserName: 'chromium' },
  webServer: { command: 'pnpm web', url: 'http://127.0.0.1:5173', reuseExistingServer: false, cwd: '../..' },
});
