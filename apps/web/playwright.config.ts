import { defineConfig } from '@playwright/test';
import path from 'node:path';

const webUrl = process.env.PLAYWRIGHT_WEB_URL ?? 'http://localhost:5173';

export default defineConfig({
  testDir: './e2e',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: webUrl,
    storageState: path.join(process.cwd(), '.playwright', 'storageState.json'),
    trace: 'retain-on-failure'
  },
  webServer: [
    {
      command: 'pnpm -C ../.. --filter @task-os/api dev',
      url: 'http://localhost:8787/health',
      reuseExistingServer: true,
      timeout: 120_000
    },
    {
      command: 'pnpm -C ../.. --filter @task-os/web dev',
      url: webUrl,
      reuseExistingServer: true,
      timeout: 120_000
    }
  ],
  globalSetup: './e2e/global-setup'
});
