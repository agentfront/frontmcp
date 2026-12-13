import { resolve } from 'path';

import { defineConfig, devices } from '@playwright/test';

const root = resolve(__dirname, '../../..');

export default defineConfig({
  testDir: './e2e/browser',
  // Its own folder under the root test-results: Playwright clears its output folder when a run starts
  outputDir: '../../../test-results/demo-e2e-esm',
  testMatch: '**/*.pw.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 90_000,
  use: {
    headless: true,
    baseURL: 'http://127.0.0.1:4404',
    ...devices['Desktop Chrome'],
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command:
      'npx vite build --config apps/e2e/demo-e2e-esm/browser-app/vite.config.ts && npx vite preview --config apps/e2e/demo-e2e-esm/browser-app/vite.config.ts',
    port: 4404,
    reuseExistingServer: !process.env['CI'],
    // The command names its config from the workspace root
    cwd: root,
  },
});
