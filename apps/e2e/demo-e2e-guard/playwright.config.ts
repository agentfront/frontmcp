import { resolve } from 'path';

import { defineConfig, devices } from '@playwright/test';

const root = resolve(__dirname, '../../..');

// Port 4405, next to the other Playwright suites and below Linux's ephemeral range, where a client socket can hold it
export default defineConfig({
  testDir: './e2e/browser',
  // Its own folder under the root test-results: Playwright clears its output folder when a run starts
  outputDir: '../../../test-results/demo-e2e-guard',
  testMatch: '**/*.pw.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  use: {
    headless: true,
    baseURL: 'http://localhost:4405',
    ...devices['Desktop Chrome'],
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'npx tsx apps/e2e/demo-e2e-guard/src/main.ts',
    port: 4405,
    timeout: 30_000,
    reuseExistingServer: !process.env['CI'],
    cwd: root,
    env: { PORT: '4405', NODE_ENV: 'test' },
  },
});
