import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ForecastApp } from './apps/forecast';

const port = parseInt(process.env['PORT'] ?? '3120', 10);

@FrontMcp({
  info: { name: 'Demo E2E Standard Schema', version: '0.1.0' },
  apps: [ForecastApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  jobs: { enabled: true },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
