import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e/browser',
  // Its own folder under the root test-results: Playwright clears its output folder when a run starts
  outputDir: '../../../test-results/demo-e2e-webmcp',
  testMatch: '**/*.pw.spec.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  retries: process.env['CI'] ? 1 : 0,
  use: {
    headless: true,
    baseURL: 'http://localhost:4403',
    ...devices['Desktop Chrome'],
  },
  projects: [
    {
      name: 'setup',
      testMatch: /global-setup\.pw\.spec\.ts/,
    },
    {
      name: 'chromium',
      dependencies: ['setup'],
      testMatch: /^(?!.*global-setup).*\.pw\.spec\.ts$/,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    // Vite itself, not `nx serve`, whose server outlives the run and holds the port
    command: 'npx vite --port 4403 --strictPort',
    port: 4403,
    timeout: 60_000,
    reuseExistingServer: !process.env['CI'],
  },
});
