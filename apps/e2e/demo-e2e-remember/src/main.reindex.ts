import { FrontMcp, LogLevel } from '@frontmcp/sdk';

import { ReindexApp } from './apps/reindex';

const port = parseInt(process.env['PORT'] ?? '3122', 10);

@FrontMcp({
  info: { name: 'Demo E2E Remember Reindex', version: '0.1.0' },
  apps: [ReindexApp],
  logging: { level: LogLevel.Warn },
  http: { port },
  auth: { mode: 'public', sessionTtl: 3600, anonymousScopes: ['anonymous'] },
  transport: { protocol: { json: true, legacy: true, strictSession: false } },
})
export default class Server {}
