import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { GlobalMemoryApp } from './apps/global-memory';

const port = parseInt(process.env['PORT'] ?? '3121', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember Global Memory', version: '0.1.0' },
  apps: [GlobalMemoryApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
