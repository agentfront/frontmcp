/**
 * Dashboard plugin server with the dashboard's own auth OFF, for the startup warnings
 * (e2e/startup-warnings.e2e.spec.ts): run it in development (FRONTMCP_DEV=1) bound beyond loopback, or with NODE_ENV
 * unset, which is production.
 */
import { DashboardApp } from '@frontmcp/plugin-dashboard';
import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { LabApp } from './apps/lab';

const parsedPort = Number.parseInt(process.env['PORT'] ?? '', 10);
const port = Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65_535 ? parsedPort : 3161;

@FrontMcp({
  info: { name: 'Demo E2E Dashboard (open)', version: '0.1.0' },
  apps: [LabApp, DashboardApp],
  auth: { mode: 'public' },
  logging: { level: LogLevel.Warn, enableConsole: true },
  http: { port },
})
export default class Server {}
