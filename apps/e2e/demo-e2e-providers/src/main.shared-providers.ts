import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { AdminApp, ConnectionPool, endpointCacheProvider, MainApp } from './apps/shared';

const port = parseInt(process.env['PORT'] ?? '3119', 10);

/** Two endpoints (/ and the standalone /admin) and two server providers: one shared, one per endpoint. */
@FrontMcp({
  info: { name: 'Demo E2E Shared Providers', version: '0.1.0' },
  apps: [MainApp, AdminApp],
  providers: [ConnectionPool, endpointCacheProvider],
  logging: { level: LogLevel.Warn },
  auth: { mode: 'public' },
  http: { port },
})
export default class Server {}
