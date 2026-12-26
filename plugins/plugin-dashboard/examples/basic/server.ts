import 'reflect-metadata';

import { DashboardApp } from '@frontmcp/plugin-dashboard';
import { FrontMcp } from '@frontmcp/sdk';

import { dashboardFor, HelpDeskApp } from './app';

// Run it from the repository's root, then open http://127.0.0.1:3000/dashboard?token=<the token>:
// NODE_ENV=development DASHBOARD_TOKEN=... yarn tsx --tsconfig tsconfig.base.json plugins/plugin-dashboard/examples/basic/server.ts
@FrontMcp({
  info: { name: 'dashboard-example', version: '1.0.0' },
  apps: [HelpDeskApp, DashboardApp],
  plugins: [dashboardFor(process.env['DASHBOARD_TOKEN'])],
  auth: { mode: 'public' },
})
export default class Server {}
