import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { UpstashApp } from './apps/upstash';

const port = parseInt(process.env['PORT'] ?? '3123', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember Upstash', version: '0.1.0' },
  apps: [UpstashApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
